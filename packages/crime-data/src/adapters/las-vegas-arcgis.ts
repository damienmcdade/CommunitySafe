import { CrimeCategory } from "../crime-category.js";
import { readJson, fetchWithRetry } from "../lib/http.js";
import type { AreaStats, CrimeDataAdapter, DataProvenance, Incident } from "../types.js";
import { cityLocalToUtcIso } from "../lib/city-time.js";
import { registerRowCache } from "../cache-registry.js";
import { riskLevelFromAreaCounts } from "../risk-bands.js";
import type { KnownArea } from "../neighborhoods.js";
import { lasVegasPolygons } from "../data/las-vegas-neighborhoods.js";

// Las Vegas — Las Vegas Metropolitan Police Department Calls for Service.
// ArcGIS FeatureServer on services1.arcgis.com (owner: Opendata_lasvegas).
//
// IMPORTANT NOTES on this dataset:
// 1. It is dispatched CFS, not closed crime reports. The feed is dominated
//    by administrative entries (404 UNKNOWN TROUBLE, 439 ASSIST CITIZEN,
//    425 SUSPICIOUS PERSON/VEHICLE, 401 TRAFFIC ACCIDENTS, alarms). We
//    filter aggressively at ingest so the per-neighborhood mix represents
//    actual reported offenses, not patrol activity.
// 2. We DO NOT keep entries that describe people in ambiguous terms
//    ("suspicious person", "unhoused disturbance") — these are not
//    confirmed crimes and including them would misrepresent neighborhoods.
// 3. LAT/LONG come through as strings — parse defensively.
// 4. Neighborhood is geocoded via PIP through 26 named Las Vegas polygons
//    (blackmad/neighborhoods) since LVMPD only publishes a 6-ward grid.

const BASE = "https://services1.arcgis.com/F1v0ufATbBQScMtY/arcgis/rest/services/MetroCFS_OpenData/FeatureServer/0/query";
const PAGE_SIZE = 2000;
// v26 bump 5 → 15. Las Vegas CFS at 0.50 scale was running 2.4×
// over on PERSONS (suggesting too few rows / annualization
// inflation) — deeper cache reduces that.
// v72 bump 15 → 40. Pre-rollout audit caught LV serving
// windowDays=21 (CONF_LOW) because 30k records from a high-volume
// CFS feed only covered ~3 weeks.
// v73 — paired with date-bounded `where` clause (Event_Date >= now-90d).
// At PAGES=40 the resulting window was 49d; LV daily volume is high
// enough that even 80k records hit the row cap before the 90d boundary.
// Bumped to 90 pages (180k records ≈ ~100 days at observed volume) to
// fully clear the SHORT_WINDOW grade-sanity flag (<60d).
const PAGES = 90;
// v107 — tiered cold load. LV is the highest-volume feed (90 pages / ~180k raw
// CFS rows, heavily filtered at ingest); a cold cache previously blocked on all
// 90 pages and could serve empty under the route timeout. Fetch the most-recent
// RECENT_PAGES first (covers current activity + every active polygon), then
// backfill the rest in the background. RECENT_PAGES is larger here because the
// raw CFS feed is dense and most rows are dropped at ingest, lowering kept-row
// yield per page.
// v113 — bump 14 → 48. At 14 pages the cold window was only ~13 filtered days
// (wd13), which trips the <30d SHORT_WINDOW guard and computes a LOW-confidence
// citywide score. That partial score is then cached in Redis L2 BEFORE the
// background deepen finishes, so the very first request after a container
// restart latches LV at LOW until the score cache TTL expires — the deepen
// fixing the row cache doesn't retroactively fix the already-cached score.
// 48 pages ≈ 96k raw rows ≈ a ≥42-day filtered window with tens of thousands of
// kept incidents, so the FIRST computed score is already HIGH (windowDays≥42 AND
// ≥1,500 incidents). The Esri edge cache (cacheHint=true) serves 48 pages at
// concurrency 4 in ~5s cold — well inside the route budget — so widening the
// cold batch costs no meaningful latency. PAGES=90 still deepens to ~100 days.
const RECENT_PAGES = 48;
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { fetchedAt: number; rows: Incident[]; full: boolean } | null = null;
let lastGoodAreas: KnownArea[] | null = null;
// v107 — in-flight fetch dedup (the OOM-guard Detroit added in v94).
let inFlightLvFetch: Promise<Incident[]> | null = null;
let bgDeepenInFlight = false;
registerRowCache(() => { cache = null; }, "las-vegas-arcgis");

interface LvRow {
  Event_Number?: string;
  Event_Date?: string;
  Type?: string;
  Type_Description?: string;
  General_Location?: string;
  Beat?: string;
  Disposition?: string;
  LAT?: string;
  LONG?: string;
  WARD?: string;
}

// Keyword groups — keep ONLY rows that name an actual offense.
//
// Tightened 2026-05-23: dropped MISSING PERSON (not a NIBRS offense
// category — usually administrative), HIT AND RUN (vehicle code, not
// NIBRS property), and the bare INTOX/DRUNK (often paired with welfare
// dispatch, not necessarily a public-intox offense). Also broadened
// SKIP_KEYS to drop more dispatch-only categories so LV's citywide
// ratio reflects actual crime reports, not total CAD events.
const PERSONS_KEYS = [
  "ASSAULT", "BATTERY", "HOMICIDE", "MURDER", "ROBBERY",
  "KIDNAP", "ABDUCT", "SEX OFFENSE", "SEX CRIME", "RAPE",
  "FAMILY DISTURBANCE", "DOMESTIC", "THREATEN", "INTIMIDATE",
];
const PROPERTY_KEYS = [
  "LARCENY", "THEFT", "AUTO THEFT", "STOLEN", "BURGLARY",
  "VANDAL", "DAMAGE", "ARSON", "FRAUD", "FORGERY",
  "EMBEZZLE", "SHOPLIFT",
];
const SOCIETY_KEYS = [
  "DRUG", "NARCOTIC", "WEAPON", "FIREARM", "DISCHARGING",
  "PROSTITUTION", "TRESPASS", "DISORDERLY CONDUCT", "DUI",
];
// Anything mentioning these is dropped at ingest — administrative
// dispatches or non-crime calls that would over-count "incidents"
// relative to NIBRS-only city feeds.
const SKIP_KEYS = [
  "ALARM", "ASSIST", "INFO", "SUSPICIOUS", "UNKNOWN TROUBLE",
  "9-1-1 DISCONNECT", "ACCIDENT", "TRAFFIC PROBLEM",
  "CIVIL MATTER", "BROADCAST", "RECKLESS DRIVER", "UNHOUSED",
  "SPECIAL ATTENTION", "FOLLOW UP", "DETAIL", "PARK, WALK",
  "WELFARE", "CHECK", "OFFICER INITIATED", "MISSING",
  "HIT AND RUN", "SHOTS FIRED", "FOUND PROPERTY", "LOST",
  "MENTAL HEALTH", "INTOX",
];

function classify(desc: string): CrimeCategory | null {
  const t = desc.toUpperCase();
  for (const k of SKIP_KEYS) if (t.includes(k)) return null;
  if (PERSONS_KEYS.some((k) => t.includes(k))) return CrimeCategory.PERSONS;
  if (PROPERTY_KEYS.some((k) => t.includes(k))) return CrimeCategory.PROPERTY;
  if (SOCIETY_KEYS.some((k) => t.includes(k))) return CrimeCategory.SOCIETY;
  return null;
}

// ---- Point-in-polygon ------------------------------------------------------

interface PolyIndex { name: string; bbox: [number, number, number, number]; rings: number[][][] }
const POLY_INDEX: PolyIndex[] = lasVegasPolygons.map((p) => {
  const rings: number[][][] = p.geometry.type === "Polygon"
    ? (p.geometry.coordinates as number[][][])
    : (p.geometry.coordinates as number[][][][]).flat();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const ring of rings) for (const [x, y] of ring) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { name: p.name, bbox: [minX, minY, maxX, maxY], rings };
});

function pointInRing(x: number, y: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    const intersect = ((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function geocodeLasVegas(lng: number, lat: number): string | null {
  for (const p of POLY_INDEX) {
    const [minX, minY, maxX, maxY] = p.bbox;
    if (lng < minX || lng > maxX || lat < minY || lat > maxY) continue;
    let parity = 0;
    for (const ring of p.rings) if (pointInRing(lng, lat, ring)) parity++;
    if (parity % 2 === 1) return p.name;
  }
  return null;
}

const PROVENANCE: DataProvenance = {
  source: "Las Vegas Metropolitan Police Department Calls for Service (Opendata Las Vegas, ArcGIS Feature Server)",
  datasetUrl: "https://opendata-lasvegas.opendata.arcgis.com/",
  recency: "Refreshed near-daily by LVMPD; data ~3 weeks behind real time",
  granularity: "neighborhood",
  disclaimer:
    "These are LVMPD dispatched calls for service rather than closed NIBRS " +
    "reports. CommunitySafe drops administrative dispatches (traffic stops, alarms, " +
    "follow-ups, assist calls, suspicious-person calls, unhoused-disturbance " +
    "entries) at ingest and only keeps rows that name an actual reported " +
    "offense. Some incidents may later be reclassified or unfounded by LVMPD " +
    "investigators.",
};

const LV_HEADERS = { Accept: "application/json", "User-Agent": "CommunitySafe/0.1 (https://github.com/damienmcdade/TravelSafe)" };
const WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

// Event_Date is a STRING column ("2026-10-11 06:59:50", Pacific wall clock),
// so compare it as a string literal — ISO order sorts lexically. A TIMESTAMP
// literal makes ArcGIS cast every row and runs ~10x slower.
function lvWhere(plan: LvPlan): string {
  return `ObjectId > ${plan.minObjectId} AND Event_Date >= '${plan.ts}' AND LAT IS NOT NULL AND LAT <> ''`;
}

// 2026-12 — plan the pull BEFORE paging. What broke:
//  1. LVMPD's layer is now the SAME ~1.08M-row snapshot (2024-01 → 2026-10-11)
//     appended SIX times (6.47M rows; one event sits at six ObjectIds ~1.08M
//     apart). Paging "Event_Date DESC" walked six interleaved copies of the
//     newest hours, so 90 pages held ~7 unique days (windowDays=7, LOW).
//  2. The feed froze on 2026-10-11. With a window anchored on "now", the
//     where-clause shrank daily, most pages fell past the end, and ArcGIS takes
//     ~55 s to reject each out-of-range offset. A cold load took 6–8 minutes,
//     stalling Railway's warm cycle and starving other cities into 503s.
// Now: find the newest row (ObjectId DESC — indexed), measure the snapshot
// block from that event's duplicate copies, restrict to the LATEST copy, end
// the 90-day window at the newest record (a frozen feed still grades, and the
// score's asOf staleness note says how old it is), count, and fetch exactly
// the pages that exist, ordered by ObjectId. Cached for an hour.
interface LvPlan { ts: string; minObjectId: number; pages: number; at: number }
let lvPlan: LvPlan | null = null;
async function lvQuery(params: Record<string, string>, label: string): Promise<{ features?: Array<{ attributes: Record<string, unknown> }>; count?: number }> {
  const url = new URL(BASE);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("f", "json");
  const res = await fetchWithRetry(url, { headers: LV_HEADERS, signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`Las Vegas ArcGIS ${res.status} ${label}`);
  const body = await readJson(res) as { features?: Array<{ attributes: Record<string, unknown> }>; count?: number; error?: unknown };
  if (body.error) throw new Error(`Las Vegas ArcGIS body error ${label}`);
  return body;
}
async function planLv(): Promise<LvPlan> {
  if (lvPlan && Date.now() - lvPlan.at < 60 * 60 * 1000) return lvPlan;
  const newest = await lvQuery({
    where: "1=1", outFields: "ObjectId,Event_Date,Event_Number", returnGeometry: "false",
    orderByFields: "ObjectId DESC", resultRecordCount: "1",
  }, "newest");
  const top = newest.features?.[0]?.attributes ?? {};
  const maxId = Number(top.ObjectId);
  const newestDate = String(top.Event_Date ?? "");
  const eventNo = String(top.Event_Number ?? "").replace(/'/g, "''");
  if (!Number.isFinite(maxId) || !/^\d{4}-\d{2}-\d{2}/.test(newestDate)) throw new Error("Las Vegas ArcGIS newest row unreadable");
  // Block size = gap between the two newest copies of the newest event. One
  // copy (feed de-duplicated upstream) → the whole layer is one block.
  let minObjectId = 0;
  if (eventNo) {
    const copies = await lvQuery({
      where: `Event_Number = '${eventNo}'`, outFields: "ObjectId", returnGeometry: "false",
      orderByFields: "ObjectId DESC", resultRecordCount: "2",
    }, "copies");
    const ids = (copies.features ?? []).map((f) => Number(f.attributes.ObjectId)).filter(Number.isFinite);
    if (ids.length === 2) minObjectId = ids[1];
  }
  const endMs = Math.min(Date.now(), +new Date(cityLocalToUtcIso(newestDate, "America/Los_Angeles")) || Date.now());
  // Window start as a Pacific wall-clock string; a few hours of UTC/Pacific
  // skew at the 90-day edge is immaterial.
  const ts = new Date(endMs - WINDOW_MS).toISOString().slice(0, 19).replace("T", " ");
  const partial: LvPlan = { ts, minObjectId, pages: 0, at: Date.now() };
  const counted = await lvQuery({ where: lvWhere(partial), returnCountOnly: "true" }, "count");
  if (typeof counted.count !== "number") throw new Error("Las Vegas ArcGIS count unreadable");
  lvPlan = { ...partial, pages: Math.min(PAGES, Math.ceil(counted.count / PAGE_SIZE)) };
  return lvPlan;
}

async function fetchPage(offset: number, plan: LvPlan): Promise<LvRow[]> {
  const url = new URL(BASE);
  // v72 followup — date-bounded query to guarantee a 90-day window
  // regardless of LVMPD's daily volume. Pre-v72 we paged by row
  // count and LV's high-volume CFS feed (~3800 filtered rows/day)
  // packed 80k records into ~21 days, tripping the grade-sanity
  // SHORT_WINDOW flag. ArcGIS TIMESTAMP literals are explicit.
  url.searchParams.set("where", lvWhere(plan));
  url.searchParams.set("outFields", "Event_Number,Event_Date,Type,Type_Description,General_Location,Beat,Disposition,LAT,LONG,WARD");
  url.searchParams.set("returnGeometry", "false");
  url.searchParams.set("orderByFields", "ObjectId DESC");
  url.searchParams.set("resultOffset", String(offset));
  url.searchParams.set("resultRecordCount", String(PAGE_SIZE));
  url.searchParams.set("cacheHint", "true"); // v87 — Esri edge cache
  url.searchParams.set("f", "json");
  const res = await fetchWithRetry(url, { headers: LV_HEADERS, signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`Las Vegas ArcGIS ${res.status} offset=${offset}`);
  const body = await readJson(res) as { features?: Array<{ attributes: LvRow }>; error?: unknown };
  // fix(audit data-sev1): ArcGIS returns HTTP 200 with an embedded
  // {error:{code:499 Token Required,...}} when a layer goes private/
  // token-gated. Without this guard that maps to 0 rows and grades the
  // whole city as zero-crime ("100/safe"). Throw so the dispatcher
  // serves last-known-good instead of a fabricated zero.
  if (body.error) throw new Error(`Las Vegas ArcGIS body error offset=${offset}`);
  return (body.features ?? []).map((f) => f.attributes);
}

function mapLvRows(rows: LvRow[]): Incident[] {
  const out: Incident[] = [];
  for (const r of rows) {
    const desc = r.Type_Description?.trim() ?? "";
    const cat = classify(desc);
    if (cat == null) continue;
    const lat = Number(r.LAT);
    const lng = Number(r.LONG);
    let area = "Unknown";
    if (!isNaN(lat) && !isNaN(lng) && lat !== 0 && lng !== 0) {
      area = geocodeLasVegas(lng, lat) ?? "Unknown";
    }
    if (area === "Unknown") continue;
    out.push({
      id: `lv-${r.Event_Number ?? out.length}`,
      area,
      // v99 — Event_Date is a naive Pacific wall-clock string ("2026-05-17 23:58:55");
      // route through cityLocalToUtcIso so the hour bucket is correct on a UTC runtime.
      occurredAt: cityLocalToUtcIso(r.Event_Date, "America/Los_Angeles"),
      nibrsCategory: cat,
      ibrOffenseDescription: desc,
      beat: r.Beat ?? (r.WARD ? `Ward ${r.WARD}` : null),
      blockLabel: undefined,
      lat: !isNaN(lat) && lat !== 0 ? lat : undefined,
      lng: !isNaN(lng) && lng !== 0 ? lng : undefined,
    });
  }
  return out;
}

// Fetch the half-open page range [startPage, endPage) with bounded concurrency.
// v72 — concurrency 4 to avoid rate-limiting the ArcGIS endpoint (same pattern
// Charlotte/Cleveland adopted after their all-parallel fetches dropped rows).
// A per-page failure degrades to [] rather than failing the whole pull.
async function fetchLvRange(startPage: number, endPage: number, plan: LvPlan): Promise<Incident[]> {
  const count = Math.max(0, endPage - startPage);
  if (count === 0) return [];
  const pages: LvRow[][] = new Array(count);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, count) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= count) return;
      pages[i] = await fetchPage((startPage + i) * PAGE_SIZE, plan).catch(() => [] as LvRow[]);
    }
  });
  await Promise.all(workers);
  return mapLvRows(pages.flat());
}

// v107 — background deep-load (see atlanta-arcgis.ts for the pattern).
async function deepenLasVegas(recentRows: Incident[], plan: LvPlan): Promise<void> {
  if (bgDeepenInFlight) return;
  if (plan.pages <= RECENT_PAGES) {
    // The recent pull already covered every page — nothing to deepen.
    cache = { fetchedAt: Date.now(), rows: recentRows, full: true };
    return;
  }
  bgDeepenInFlight = true;
  try {
    const rest = await fetchLvRange(RECENT_PAGES, plan.pages, plan);
    if (rest.length === 0) return;
    const byId = new Map<string, Incident>();
    for (const r of recentRows) byId.set(r.id, r);
    for (const r of rest) if (!byId.has(r.id)) byId.set(r.id, r);
    const merged = Array.from(byId.values());
    cache = { fetchedAt: Date.now(), rows: merged, full: true };
    lastGoodAreas = buildLasVegasAreas(merged);
  } catch (err) {
    console.warn("[lv] deepen failed:", (err as Error).message);
  } finally {
    bgDeepenInFlight = false;
  }
}

export async function getRowsLasVegas(): Promise<Incident[]> {
  const now = Date.now();
  if (cache && cache.rows.length > 0 && now - cache.fetchedAt < CACHE_TTL_MS) return cache.rows;
  if (inFlightLvFetch) return inFlightLvFetch;
  inFlightLvFetch = (async () => {
    try {
      const plan = await planLv();
      const recent = await fetchLvRange(0, Math.min(RECENT_PAGES, plan.pages), plan);
      if (recent.length > 0) {
        cache = { fetchedAt: now, rows: recent, full: false };
        lastGoodAreas = buildLasVegasAreas(recent);
        void deepenLasVegas(recent, plan);
        return recent;
      }
      return cache?.rows ?? [];
    } catch (err) {
      console.warn("[lv] fetch failed:", (err as Error).message);
      return cache?.rows ?? [];
    } finally {
      inFlightLvFetch = null;
    }
  })();
  return inFlightLvFetch;
}

function buildLasVegasAreas(rows: Incident[]): KnownArea[] {
  const agg = new Map<string, { latSum: number; lngSum: number; count: number }>();
  for (const r of rows) {
    if (!r.area || r.area === "Unknown") continue;
    if (r.lat == null || r.lng == null) continue;
    const e = agg.get(r.area) ?? { latSum: 0, lngSum: 0, count: 0 };
    e.latSum += r.lat; e.lngSum += r.lng; e.count += 1;
    agg.set(r.area, e);
  }
  return Array.from(agg.entries())
    .filter(([, e]) => e.count >= 3)
    .map(([name, e]) => ({
      slug: `lv-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
      label: name,
      jurisdiction: "Las Vegas",
      centroid: { lat: e.latSum / e.count, lng: e.lngSum / e.count },
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// v107 — non-blocking discover with LKG fallback (see atlanta-arcgis.ts).
export async function getDiscoveredAreasLasVegas(): Promise<KnownArea[]> {
  if (cache && cache.rows.length > 0) {
    return buildLasVegasAreas(cache.rows);
  }
  if (lastGoodAreas && lastGoodAreas.length > 0) {
    void getRowsLasVegas().catch(() => {});  // refresh in background
    return lastGoodAreas;
  }
  const rows = await getRowsLasVegas().catch(() => [] as Incident[]);
  if (rows.length === 0) return [];
  return buildLasVegasAreas(rows);
}

function labelForLasVegasSlug(slug: string, rows: Incident[]): string | null {
  const s = slug.toLowerCase();
  const want = s.startsWith("lv-") ? s.slice(3) : s;
  for (const r of rows) {
    const candidate = r.area.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (candidate === want) return r.area;
  }
  return null;
}

export const lasVegasAdapter: CrimeDataAdapter = {
  name: "las-vegas-arcgis",
  isComplete: () => cache?.full ?? false,

  async getAreaStats(area: string): Promise<AreaStats | null> {
    const rows = await getRowsLasVegas();
    const label = labelForLasVegasSlug(area, rows);
    if (!label) return null;
    const inArea = rows.filter((r) => r.area === label);
    if (inArea.length === 0) return null;
    const riskLevel = riskLevelFromAreaCounts(rows, inArea.length, [30, 100, 250, 500]);
    return { area: label, crimeRate: null, violentCrimeRate: null, propertyCrimeRate: null, riskLevel, provenance: PROVENANCE };
  },

  async getIncidents(area: string, opts?: { limit?: number; since?: Date }) {
    const rows = await getRowsLasVegas();
    const label = labelForLasVegasSlug(area, rows);
    if (!label) return [];
    let filtered = rows.filter((r) => r.area === label);
    if (opts?.since) filtered = filtered.filter((r) => new Date(r.occurredAt) >= opts.since!);
    filtered.sort((a, b) => +new Date(b.occurredAt) - +new Date(a.occurredAt));
    return filtered.slice(0, opts?.limit ?? 50);
  },

  async getRecentReports(area: string, opts?: { limit?: number }) {
    return this.getIncidents(area, { limit: opts?.limit ?? 20 });
  },
};
