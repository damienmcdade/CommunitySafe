import { CrimeCategory } from "../crime-category.js";
import type { AreaStats, CrimeDataAdapter, DataProvenance, Incident } from "../types.js";
import { cityLocalToUtcIso } from "../lib/city-time.js";
import { registerRowCache } from "../cache-registry.js";
import { riskLevelFromAreaCounts } from "../risk-bands.js";
import type { KnownArea } from "../neighborhoods.js";
import { fetchSocrata } from "../lib/http.js";
import { cincinnatiPolygons } from "../data/cincinnati-neighborhoods.js";

// Cincinnati — "Cincinnati Police Department Reported Crime Dataset", Socrata
// t9kw-3jfx on data.cincinnati-oh.gov (2020 → today, refreshed daily).
//
// 2026-12 — the previous dataset (7aqy-xrv9, STARS offenses after 6/3/2024) was
// made PRIVATE: every request, even `$limit=1`, now answers 403 "You must be
// logged in to access this resource". That blanked Cincinnati (map, grade,
// picker) and the daily freshness monitor flagged it as no-data. t9kw-3jfx is
// the city's consolidated replacement with the same STARS categories under new
// column names (starscategory / starscategorytype / reportdate / eventdate /
// lat_x / lon_x / snaneighborhood).
//
// Neighborhood assignment: t9kw-3jfx spells SNAs differently from the boundary
// file the map draws ("Mt. Airy" vs "Mount Airy", "Downtown" vs
// "CBD/Riverfront") and merges some ("English Woods_North Fairmount",
// "Riverside_Sedamsville"). Name-matching would silently drop those areas off
// the map, so each incident is placed by POINT-IN-POLYGON against the same 51
// boundaries (data/cincinnati-neighborhoods.ts, generated from the web
// geojson). That keeps every slug identical to the previous adapter
// (cin-mount-airy, cin-cbd-riverfront, …). Rows without coordinates fall back
// to a normalized name.
//
// Still NEVER request demographic columns; the $select stays explicit.

const BASE = "https://data.cincinnati-oh.gov/resource/t9kw-3jfx.json";
const ROW_LIMIT = 50_000;
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { fetchedAt: number; rows: Incident[] } | null = null;
registerRowCache(() => { cache = null; }, "cincinnati-socrata");

interface CinRow {
  reportnumber?: string;
  /// e.g. "Theft from Auto", "Aggravated Assault", "Part 2".
  starscategory?: string;
  /// "Violent Crime" | "Property Crime" | "Part 2" — UCR Part-1/Part-2 split.
  starscategorytype?: string;
  /// Date the incident occurred. Preferred over reportdate.
  eventdate?: string;
  reportdate?: string;
  snaneighborhood?: string;
  lat_x?: string;
  lon_x?: string;
}

// Map STARS type to our 3-bucket NIBRS taxonomy (FBI UCR Part 1 Violent /
// Property, everything else Society).
function mapToNibrs(row: CinRow): CrimeCategory {
  const t = (row.starscategorytype ?? "").trim().toLowerCase();
  if (t.includes("violent")) return CrimeCategory.PERSONS;
  if (t.includes("property")) return CrimeCategory.PROPERTY;
  return CrimeCategory.SOCIETY;
}

function titleCase(s: string): string {
  return s.toLowerCase().split(/\s+/).map((w) => w ? w[0].toUpperCase() + w.slice(1) : w).join(" ");
}

interface PolyIndex { name: string; bbox: [number, number, number, number]; rings: number[][][] }
const POLY_INDEX: PolyIndex[] = cincinnatiPolygons.map((p) => {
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
function geocodeCincinnati(lng: number, lat: number): string | null {
  for (const p of POLY_INDEX) {
    const [minX, minY, maxX, maxY] = p.bbox;
    if (lng < minX || lng > maxX || lat < minY || lat > maxY) continue;
    let parity = 0;
    for (const ring of p.rings) if (pointInRing(lng, lat, ring)) parity++;
    if (parity % 2 === 1) return p.name;
  }
  return null;
}

// Name fallback for rows with no usable coordinates. Composite SNAs
// ("A_B") and the out-of-city bucket can't be placed honestly → Unknown
// (still counted citywide, excluded from discovery).
const NAME_ALIASES: Record<string, string> = { "downtown": "Cbd/riverfront", "roll hill": "Villages At Roll Hill" };
function nameFallback(raw: string | undefined): string {
  const n = (raw ?? "").trim();
  if (!n || n.includes("_") || /unknown|outside/i.test(n)) return "Unknown";
  const alias = NAME_ALIASES[n.toLowerCase()];
  if (alias) return alias;
  return titleCase(n.replace(/^Mt\.\s*/i, "Mount "));
}

const PROVENANCE: DataProvenance = {
  source: "Cincinnati Police Department Reported Crime Dataset (City of Cincinnati Open Data)",
  datasetUrl: "https://data.cincinnati-oh.gov/d/t9kw-3jfx",
  recency: "Refreshed daily by CPD; reporting lag varies (some incidents filed weeks/months after occurrence)",
  granularity: "neighborhood",
  disclaimer:
    "Incidents are reported by the Cincinnati Police Department and placed into " +
    "the city's statistical neighborhoods by location. CommunitySafe does NOT " +
    "request or display any victim / suspect demographic columns — only " +
    "neighborhood, offense, date, and coordinates.",
};

// v99 — naive-local upstream timestamp → UTC via the city's clock so the
// hour-of-day histogram is right. Unparseable input drops the row.
function safeIso(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const iso = cityLocalToUtcIso(raw, "America/New_York");
  return +new Date(iso) <= 0 ? null : iso;
}

// Explicit $select — never request demographic columns.
const CIN_SELECT = "reportnumber,starscategory,starscategorytype,eventdate,reportdate,snaneighborhood,lat_x,lon_x";
const CIN_WHERE = "reportdate IS NOT NULL";

async function fetchCin(): Promise<Incident[]> {
  // Date-bounded and UNORDERED: the 365-day window is ~24k rows (well under
  // the 50k ceiling), so Socrata needs no slow server-side ORDER BY across the
  // multi-year table; downstream code sorts by occurredAt.
  const rows = await fetchSocrata<CinRow>("Cincinnati Socrata", {
    url: BASE,
    select: CIN_SELECT,
    where: CIN_WHERE,
    windowDays: 400,
    dateField: "reportdate",
    limit: ROW_LIMIT,
  });
  const out: Incident[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const occurredAt = safeIso(r.eventdate ?? r.reportdate);
    if (!occurredAt) continue;
    const lat = Number(r.lat_x);
    const lng = Number(r.lon_x);
    const hasPoint = Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0 && lng !== 0;
    const area = (hasPoint ? geocodeCincinnati(lng, lat) : null) ?? nameFallback(r.snaneighborhood);
    out.push({
      id: `cin-${r.reportnumber ?? i}`,
      area,
      occurredAt,
      nibrsCategory: mapToNibrs(r),
      ibrOffenseDescription: r.starscategory?.trim() || r.starscategorytype?.trim() || "Unknown",
      beat: null,
      blockLabel: undefined,
      lat: hasPoint ? lat : undefined,
      lng: hasPoint ? lng : undefined,
    });
  }
  return out;
}

// v107 — in-flight fetch dedup (the OOM-guard Detroit added in v94): the
// dispatcher fans a per-area Promise.all over every neighbourhood, so a cold
// cache previously fired N concurrent full fetches. Concurrent callers now
// await the same promise.
let inFlightCincinnatiFetch: Promise<Incident[]> | null = null;
export async function getRowsCincinnati(): Promise<Incident[]> {
  const now = Date.now();
  if (cache && cache.rows.length > 0 && now - cache.fetchedAt < CACHE_TTL_MS) return cache.rows;
  if (inFlightCincinnatiFetch) return inFlightCincinnatiFetch;
  inFlightCincinnatiFetch = (async () => {
    try {
      const rows = await fetchCin();
      if (rows.length > 0) cache = { fetchedAt: now, rows };
      return rows;
    } catch (err) {
      console.warn("[cincinnati] fetch failed:", (err as Error).message);
      return cache?.rows ?? [];
    } finally {
      inFlightCincinnatiFetch = null;
    }
  })();
  return inFlightCincinnatiFetch;
}

export async function getDiscoveredAreasCincinnati(): Promise<KnownArea[]> {
  const rows = await getRowsCincinnati();
  const agg = new Map<string, { latSum: number; lngSum: number; count: number }>();
  for (const r of rows) {
    if (!r.area || r.area === "Unknown") continue;
    // v95p38 — drop purely-numeric labels. Cincinnati's upstream feed
    // occasionally returns the SNA's internal numeric code instead of
    // the name (rows where the SNA join failed). Surfacing "1" or
    // "259" as a "neighborhood" is unrecognizable to users — we'd
    // rather show fewer, named areas.
    if (/^\d+$/.test(r.area.trim())) continue;
    if (r.lat == null || r.lng == null) continue;
    const e = agg.get(r.area) ?? { latSum: 0, lngSum: 0, count: 0 };
    e.latSum += r.lat; e.lngSum += r.lng; e.count += 1;
    agg.set(r.area, e);
  }
  return Array.from(agg.entries())
    .filter(([, e]) => e.count >= 1)  // v89 — was 3; Cincinnati has 52 official SNAs
    .map(([name, e]) => ({
      slug: `cin-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`,
      label: name,
      jurisdiction: "Cincinnati",
      centroid: { lat: e.latSum / e.count, lng: e.lngSum / e.count },
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function labelForCincinnatiSlug(slug: string, rows: Incident[]): string | null {
  const s = slug.toLowerCase();
  const want = s.startsWith("cin-") ? s.slice(4) : s;
  for (const r of rows) {
    const candidate = r.area.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (candidate === want) return r.area;
  }
  return null;
}

export const cincinnatiAdapter: CrimeDataAdapter = {
  name: "cincinnati-socrata",

  async getAreaStats(area: string): Promise<AreaStats | null> {
    const rows = await getRowsCincinnati();
    const label = labelForCincinnatiSlug(area, rows);
    if (!label) return null;
    const inArea = rows.filter((r) => r.area === label);
    if (inArea.length === 0) return null;
    const riskLevel = riskLevelFromAreaCounts(rows, inArea.length, [30, 80, 160, 300]);
    return { area: label, crimeRate: null, violentCrimeRate: null, propertyCrimeRate: null, riskLevel, provenance: PROVENANCE };
  },

  async getIncidents(area: string, opts?: { limit?: number; since?: Date }) {
    const rows = await getRowsCincinnati();
    const label = labelForCincinnatiSlug(area, rows);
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
