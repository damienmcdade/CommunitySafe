import { CrimeCategory } from "../crime-category.js";
import type { AreaStats, CrimeDataAdapter, DataProvenance, Incident } from "../types.js";
import { registerRowCache } from "../cache-registry.js";
import { riskLevelFromAreaCounts } from "../risk-bands.js";
import type { KnownArea } from "../neighborhoods.js";
import { USER_AGENT, readJson, fetchWithRetry } from "../lib/http.js";
import { titleCaseOffense } from "../lib/titlecase-offense.js";
import { cityLocalToUtcIso } from "../lib/city-time.js";
import { tucsonPolygons } from "../data/tucson-neighborhoods.js";
import { fetchPagesTolerant } from "../lib/paged.js";

// Tucson, AZ — Tucson Police Department "TPD Reported Crimes — Last 45 Days"
// on the City of Tucson's ArcGIS Online org (services3/9coHY2fvuFjG9HQX).
//
// 2026-12 — the previous source (gis.tucsonaz.gov PublicMaps/
// OpenData_PublicSafety MapServer/24) was RETIRED: the whole service now
// answers 404 "Service not found", so every page failed and Tucson served
// nothing (0 areas on the map, flagged by the freshness monitor). TPD now
// publishes yearly TPDOpenData_ReportedCrimes_<YYYY> layers plus this rolling
// 45-day layer with the same schema. The 45-day layer is current to within a
// day or two and is ~16 pages, versus 150+ for a full year at maxRecordCount
// 1000; the score already handles short windows (DC grades on 30 days).
//
// CRITICAL: the new schema is ONE ROW PER PERSON PER ROLE (Victim, Offender,
// Arrestee, Witness, Reporting Party…), so a single shoplifting incident can
// appear 3–5 times. Rows are de-duplicated to one per (IncidentNumber,
// Offense) or every grade would be inflated several-fold. The layer also
// carries demographic columns (Race, Sex, AgeGroup…) — they are NEVER
// requested; outFields is explicit.
//
// Neighborhoods: each incident is still placed by point-in-polygon into the
// 154 official neighborhood-association boundaries (the same polygons the map
// draws), using the PublicLatitude/PublicLongitude columns (block-level,
// already generalized by TPD).
// Source: https://services3.arcgis.com/9coHY2fvuFjG9HQX/arcgis/rest/services/TPD_ReportedCrimesLast45Days/FeatureServer/0
const BASE =
  "https://services3.arcgis.com/9coHY2fvuFjG9HQX/arcgis/rest/services/TPD_ReportedCrimesLast45Days/FeatureServer/0/query";
const TUCSON_TZ = "America/Phoenix"; // fixed UTC-7, no DST
const PAGE_SIZE = 1000; // = server maxRecordCount
const PAGES = 24; // ~16k person-role rows observed in 45 days → 24 pages (24k) has headroom
// UCR summary codes that are not crimes in this city: "27" = arrest made for
// another jurisdiction's warrant.
const EXCLUDED_UCR = ["27"];
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { fetchedAt: number; rows: Incident[] } | null = null;
registerRowCache(() => {
  cache = null;
}, "tucson-arcgis");

interface TucsonFeature {
  attributes: {
    OBJECTID?: number;
    IncidentNumber?: string;
    Offense?: string; // 4-digit TPD offense code; with IncidentNumber, the dedupe key
    OccurredDateTime?: number; // epoch ms, local wall clock stored as UTC-7
    StatuteDescription?: string; // e.g. "Larceny - Shoplifting"
    UCRSummary?: string;
    Division?: string;
    PublicLatitude?: number;
    PublicLongitude?: number;
  };
}

// STATUTDESC → CommunitySafe bucket (Crimes Against Persons / Property /
// Society). Robbery is filed under Property by NIBRS but the FBI UCR counts it
// as a Part-1 VIOLENT offense, so force it to PERSONS (same convention as the
// Long Beach / Dallas / Saint Paul adapters).
function classify(statutDesc: string | undefined): CrimeCategory {
  const s = (statutDesc ?? "").toUpperCase();
  if (s.includes("ROBBERY")) return CrimeCategory.PERSONS;
  if (
    s.includes("ASSAULT") ||
    s.includes("HOMICIDE") ||
    s.includes("MURDER") ||
    s.includes("RAPE") ||
    s.includes("SEX") || // "Sex Offenses ...", "Sexual Assault ..."
    s.includes("KIDNAP")
  ) {
    return CrimeCategory.PERSONS;
  }
  if (
    s.includes("BURGLARY") ||
    s.includes("THEFT") ||
    s.includes("LARCENY") ||
    s.includes("VEHICLE") ||
    s.includes("AUTO") ||
    s.includes("ARSON") ||
    s.includes("VANDALISM") ||
    s.includes("FRAUD")
  ) {
    return CrimeCategory.PROPERTY;
  }
  return CrimeCategory.SOCIETY;
}

// Catch-all bucket for points outside every neighborhood polygon (county
// edges, washes, the rare NULL-geometry row). Counts citywide but is not a
// browsable neighborhood, so it's excluded from discovery.
const NON_NEIGHBORHOOD = new Set(["Unknown", ""]);

function slugifyNeighborhood(name: string): string {
  return `tuc-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
}

// Point-in-polygon geocoder over the 154 official Tucson neighborhoods.
// bbox-prefiltered ray casting — same self-contained pattern as the
// Long Beach / Indianapolis / Boston adapters. All ArcGIS rings of a feature
// are XOR-folded so interior holes are respected.
interface PolyIndex { name: string; bbox: [number, number, number, number]; rings: number[][][] }
const POLY_INDEX: PolyIndex[] = tucsonPolygons.map((p) => {
  const rings = p.geometry.coordinates;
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

// Distance (in degrees) from a point to a line segment — used by the
// boundary-seam snap below.
function distPointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + t * dx, cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

// Tucson's 154 neighborhood-association boundaries do NOT tile the whole city,
// and the polygons are rounded to 5 decimals (~1m). An incident geocoded to a
// street centerline that runs along an NHA edge can land a few meters OUTSIDE
// the polygon. SNAP_TOLERANCE_DEG ≈ 50m recovers those genuine seam losses
// while leaving incidents that fall in real coverage gaps (commercial
// corridors, areas with no neighborhood association) as "Unknown" — they still
// count citywide but aren't attributed to an arbitrary nearest neighborhood.
const SNAP_TOLERANCE_DEG = 0.0005; // ~50m at Tucson's latitude

function geocodeTucson(lng: number, lat: number): string | null {
  let nearestName: string | null = null;
  let nearestDist = SNAP_TOLERANCE_DEG;
  for (const p of POLY_INDEX) {
    const [minX, minY, maxX, maxY] = p.bbox;
    // Exact containment (fast path).
    if (lng >= minX && lng <= maxX && lat >= minY && lat <= maxY) {
      let parity = 0;
      for (const ring of p.rings) if (pointInRing(lng, lat, ring)) parity++;
      if (parity % 2 === 1) return p.name;
    }
    // Boundary-seam snap: only consider polygons whose bbox is within the
    // tolerance, then measure true distance to the nearest edge.
    if (lng < minX - SNAP_TOLERANCE_DEG || lng > maxX + SNAP_TOLERANCE_DEG ||
        lat < minY - SNAP_TOLERANCE_DEG || lat > maxY + SNAP_TOLERANCE_DEG) continue;
    for (const ring of p.rings) {
      for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const d = distPointToSegment(lng, lat, ring[j][0], ring[j][1], ring[i][0], ring[i][1]);
        if (d < nearestDist) { nearestDist = d; nearestName = p.name; }
      }
    }
  }
  return nearestName;
}

const PROVENANCE: DataProvenance = {
  source: "Tucson Police Department (City of Tucson ArcGIS Open Data)",
  datasetUrl: "https://services3.arcgis.com/9coHY2fvuFjG9HQX/arcgis/rest/services/TPD_ReportedCrimesLast45Days/FeatureServer/0",
  recency: "Rolling last-45-days feed, refreshed by the Tucson Police Department",
  granularity: "neighborhood",
  disclaimer:
    "Incidents are reported by the Tucson Police Department and geocoded to one of " +
    "154 official Tucson neighborhood-association boundaries — not live, not street-level. " +
    "CommunitySafe does not track individuals.",
};

// OccurredDateTime is an epoch timestamp of the occurrence. Tucson is a fixed
// UTC-7 with no DST, so it's already an absolute instant — pass it straight
// through. Missing → the helper's drop-the-row epoch sentinel.
function occurredAtFor(ms: number | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return cityLocalToUtcIso(null, TUCSON_TZ);
  return new Date(ms).toISOString();
}

async function fetchPage(offset: number): Promise<TucsonFeature[]> {
  const url = new URL(BASE);
  url.searchParams.set("where", `UCRSummary NOT IN (${EXCLUDED_UCR.map((c) => `'${c}'`).join(",")}) OR UCRSummary IS NULL`);
  // Explicit — never request the demographic columns this layer carries.
  url.searchParams.set("outFields", "OBJECTID,IncidentNumber,Offense,OccurredDateTime,StatuteDescription,UCRSummary,Division,PublicLatitude,PublicLongitude");
  url.searchParams.set("returnGeometry", "false");
  url.searchParams.set("orderByFields", "OBJECTID");
  url.searchParams.set("resultOffset", String(offset));
  url.searchParams.set("resultRecordCount", String(PAGE_SIZE));
  url.searchParams.set("cacheHint", "true");
  url.searchParams.set("f", "json");
  const res = await fetchWithRetry(url, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw new Error(`Tucson ArcGIS ${res.status} offset=${offset}`);
  const body = (await readJson(res)) as { features?: TucsonFeature[]; error?: unknown };
  // Throw on the embedded ArcGIS error envelope (HTTP 200 + {error:{...}}) so a
  // token-gated/failed layer serves last-known-good instead of grading as zero-crime.
  if (body.error) throw new Error(`Tucson ArcGIS body error offset=${offset}`);
  return body.features ?? [];
}

async function fetchTucson(): Promise<Incident[]> {
  const results = await fetchPagesTolerant<TucsonFeature>(
    "tucson", PAGES, 4, (page) => fetchPage(page * PAGE_SIZE),
  );
  // One row per (incident, offense): the layer repeats each offense once per
  // person/role attached to the report.
  const seen = new Set<string>();
  const out: Incident[] = [];
  for (const f of results.flat()) {
    const a = f.attributes;
    if (typeof a.OccurredDateTime !== "number") continue;
    const key = `${a.IncidentNumber ?? a.OBJECTID}|${a.Offense ?? a.StatuteDescription ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const lat = a.PublicLatitude;
    const lng = a.PublicLongitude;
    const valid = typeof lat === "number" && typeof lng === "number" && lat !== 0 && lng !== 0;
    const nbhd = valid ? geocodeTucson(lng!, lat!) : null;
    out.push({
      id: `tuc-${a.IncidentNumber ?? a.OBJECTID}-${a.Offense ?? ""}`,
      area: nbhd ?? "Unknown",
      occurredAt: occurredAtFor(a.OccurredDateTime),
      nibrsCategory: classify(a.StatuteDescription),
      ibrOffenseDescription: titleCaseOffense(a.StatuteDescription ?? "Unknown"),
      beat: a.Division ?? null,
      blockLabel: undefined,
      lat: valid ? lat : undefined,
      lng: valid ? lng : undefined,
    });
  }
  return out;
}

// In-flight fetch dedup: the dispatcher fans a per-area Promise.all over every
// neighbourhood, so a cold cache would otherwise fire N concurrent full fetches.
let inFlightFetch: Promise<Incident[]> | null = null;
export async function getRowsTucson(): Promise<Incident[]> {
  const now = Date.now();
  if (cache && cache.rows.length > 0 && now - cache.fetchedAt < CACHE_TTL_MS) return cache.rows;
  if (inFlightFetch) return inFlightFetch;
  inFlightFetch = (async () => {
    try {
      const rows = await fetchTucson();
      if (rows.length > 0) cache = { fetchedAt: now, rows };
      return rows;
    } catch (err) {
      console.warn("[tucson] fetch failed:", (err as Error).message);
      return cache?.rows ?? [];
    } finally {
      inFlightFetch = null;
    }
  })();
  return inFlightFetch;
}

export async function getDiscoveredAreasTucson(): Promise<KnownArea[]> {
  const rows = await getRowsTucson();
  const agg = new Map<string, { latSum: number; lngSum: number; count: number }>();
  for (const r of rows) {
    if (!r.area || NON_NEIGHBORHOOD.has(r.area)) continue;
    if (r.lat == null || r.lng == null) continue;
    const e = agg.get(r.area) ?? { latSum: 0, lngSum: 0, count: 0 };
    e.latSum += r.lat;
    e.lngSum += r.lng;
    e.count += 1;
    agg.set(r.area, e);
  }
  return Array.from(agg.entries())
    .filter(([, e]) => e.count >= 3)
    .map(([name, e]) => ({
      slug: slugifyNeighborhood(name),
      label: name,
      jurisdiction: "Tucson",
      centroid: { lat: e.latSum / e.count, lng: e.lngSum / e.count },
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function labelForSlug(slug: string, rows: Incident[]): string | null {
  const want = slug.toLowerCase();
  for (const r of rows) {
    if (slugifyNeighborhood(r.area) === want) return r.area;
  }
  return null;
}

export const tucsonAdapter: CrimeDataAdapter = {
  name: "tucson-arcgis",
  async getAreaStats(area: string): Promise<AreaStats | null> {
    const rows = await getRowsTucson();
    const label = labelForSlug(area, rows);
    if (!label) return null;
    const inArea = rows.filter((r) => r.area === label);
    if (inArea.length === 0) return null;
    const riskLevel = riskLevelFromAreaCounts(rows, inArea.length, [40, 120, 250, 500]);
    return {
      area: label,
      crimeRate: null,
      violentCrimeRate: null,
      propertyCrimeRate: null,
      riskLevel,
      provenance: PROVENANCE,
    };
  },
  async getIncidents(area, opts) {
    const rows = await getRowsTucson();
    const label = labelForSlug(area, rows);
    if (!label) return [];
    let filtered = rows.filter((r) => r.area === label);
    if (opts?.since) filtered = filtered.filter((r) => new Date(r.occurredAt) >= opts.since!);
    filtered.sort((a, b) => +new Date(b.occurredAt) - +new Date(a.occurredAt));
    return filtered.slice(0, opts?.limit ?? 50);
  },
  async getRecentReports(area, opts) {
    return this.getIncidents(area, { limit: opts?.limit ?? 20 });
  },
};
