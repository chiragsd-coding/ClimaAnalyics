/**
 * Hazard data cache (.data/hazard-cache/) — normalized, gitignored local copies
 * of public datasets, produced by `bun scripts/refresh-hazard-data.ts`.
 *
 * Evaluators in src/lib/scoring.ts read ONLY these normalized files at scoring
 * time — never the network. If a file/meta is missing or unreadable the sampler
 * factory returns null and the caller keeps its documented honest fallback.
 *
 * Normalized formats (kept deliberately dead simple):
 *  - <name>.f32            raw little-endian float32 row-major grid (ny × nx)
 *  - <name>.meta.json      GridMeta (orientation, spacing, provenance)
 *
 * Missing values are NaN in the .f32 payload (ocean cells, skipped cells).
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const HAZARD_CACHE_DIR = join(process.cwd(), ".data", "hazard-cache");

export type GridMeta = {
  kind: "worldclim_bio5" | "gfwed_fwi_top3" | "usdm_drought" | "ncei_snow";
  nx: number; // columns (longitude)
  ny: number; // rows (latitude)
  lon0: number; // longitude of column 0 center (°E)
  lat0: number; // latitude of row 0 center (°N)
  dLon: number; // column step (°) — always positive; wraps globally
  dLat: number; // row step (°) — positive when rows ascend with latitude, negative when they descend
  source: string;
  source_url: string;
  variable: string;
  units: string;
  period: string;
  retrieved_at: string;
  notes?: string;
};

function readMeta(dir: string, name: string): GridMeta | null {
  const p = join(dir, `${name}.meta.json`);
  if (!existsSync(p)) return null;
  try {
    const m = JSON.parse(readFileSync(p, "utf8")) as GridMeta;
    if (!m || typeof m.nx !== "number" || typeof m.ny !== "number") return null;
    return m;
  } catch {
    return null;
  }
}

type Grid = { meta: GridMeta; data: Float32Array };

const gridCache = new Map<string, Grid | null>();

function loadGrid(dir: string, name: string): Grid | null {
  const key = `${dir}|${name}`;
  if (gridCache.has(key)) return gridCache.get(key)!;
  let g: Grid | null = null;
  const meta = readMeta(dir, name);
  const bin = join(dir, `${name}.f32`);
  if (meta && existsSync(bin)) {
    try {
      const buf = readFileSync(bin);
      const expected = meta.nx * meta.ny * 4;
      if (buf.byteLength >= expected) {
        g = { meta, data: new Float32Array(buf.buffer, buf.byteOffset, meta.nx * meta.ny) };
      }
    } catch {
      g = null;
    }
  }
  gridCache.set(key, g);
  return g;
}

/** Nearest-cell index with global wrap on longitude; null outside the latitude span. */
function cellAt(g: Grid, lat: number, lon: number): { r: number; c: number } | null {
  const { meta } = g;
  const nLon = meta.dLon;
  let c = Math.floor((lon - meta.lon0) / nLon + 0.5);
  c = ((c % meta.nx) + meta.nx) % meta.nx;
  const latStep = meta.dLat;
  const dRows = latStep > 0 ? (lat - meta.lat0) / latStep : (meta.lat0 - lat) / -latStep;
  const r = Math.floor(dRows + 0.5);
  if (r < 0 || r >= meta.ny) return null;
  return { r, c };
}

function valueAt(g: Grid, r: number, c: number): number {
  return g.data[r * g.meta.nx + c];
}

/**
 * WorldClim v2.1 BIO5 (max temperature of warmest month, °C) sampler.
 * Spec fallback 1: if the nearest cell is empty (ocean/coast gap), take the
 * nearest valid cell within 0.5°; if none, returns null → caller's fallback 3.
 * Returns null when the cache is absent/corrupt (caller keeps its fallback).
 */
export function createBio5Sampler(
  dir: string = HAZARD_CACHE_DIR
): ((lat: number, lon: number) => { t: number } | null) | null {
  const g = loadGrid(dir, "worldclim10m_bio5");
  if (!g) return null;
  const { meta } = g;
  // Spec fallback 1: nearest valid cell within 0.5° (degree window, not cells —
  // works for any grid spacing; a point whose whole 0.5° neighbourhood is NaN
  // gets the honest fallback 3 instead of a value that is too far away).
  const offLat = Math.max(1, Math.ceil(0.50001 / Math.abs(meta.dLat)));
  const offLon = Math.max(1, Math.ceil(0.50001 / Math.abs(meta.dLon)));
  return (lat, lon) => {
    const cell = cellAt(g, lat, lon);
    if (!cell) return null;
    const v = valueAt(g, cell.r, cell.c);
    if (!Number.isNaN(v) && Math.abs(v) < 1e30) return { t: v };
    // search a degree-limited neighbourhood and take the truly NEAREST valid
    // cell (degree distance; ties broken by smaller row/col offset)
    let best: { v: number; d2: number } | null = null;
    for (let dr = -offLat; dr <= offLat; dr++) {
      const dLat = Math.abs(dr * meta.dLat);
      if (dLat > 0.50001) continue;
      for (let dc = -offLon; dc <= offLon; dc++) {
        if (dr === 0 && dc === 0) continue;
        const dLon = Math.abs(dc * meta.dLon);
        if (dLon > 0.50001) continue;
        const r = cell.r + dr;
        if (r < 0 || r >= meta.ny) continue;
        const c = ((cell.c + dc) % meta.nx + meta.nx) % meta.nx;
        const v2 = valueAt(g, r, c);
        if (Number.isNaN(v2) || Math.abs(v2) >= 1e30) continue;
        const d2 = dLat * dLat + dLon * dLon;
        if (!best || d2 < best.d2) best = { v: v2, d2 };
      }
    }
    return best ? { t: best.v } : null;
  };
}

/**
 * GFWED FWI climatology sampler (per-cell peak-season FWI, see meta `notes`).
 * Strict nearest cell — wildfire.md gives no nearest-neighbour escape for FWI;
 * a NaN (ocean / GFWED-skipped cell) returns null → caller's fallback.
 */
export function createFwiSampler(
  dir: string = HAZARD_CACHE_DIR
): ((lat: number, lon: number) => { fwi: number } | null) | null {
  const g = loadGrid(dir, "gfwed_fwi_top3");
  if (!g) return null;
  return (lat, lon) => {
    const cell = cellAt(g, lat, lon);
    if (!cell) return null;
    const v = valueAt(g, cell.r, cell.c);
    if (Number.isNaN(v) || Math.abs(v) >= 1e30) return null;
    return { fwi: v };
  };
}

/**
 * U.S. Drought Monitor county percent-area D2–D4 sampler (drought.md fallback 1,
 * the substitute for the unreachable SPEI-GDM primary). Grid value = F, the
 * mean share (0–1) of the county's area in D2–D4 over 2000–2022, tiled on a
 * 0.25° grid by nearest county internal point. Strict nearest cell: NaN (outside
 * the U.S.) returns null → caller keeps its "not assessed" fallback.
 */
export function createDroughtSampler(
  dir: string = HAZARD_CACHE_DIR
): ((lat: number, lon: number) => { f: number } | null) | null {
  const g = loadGrid(dir, "usdm_drought_f");
  if (!g) return null;
  return (lat, lon) => {
    const cell = cellAt(g, lat, lon);
    if (!cell) return null;
    const v = valueAt(g, cell.r, cell.c);
    if (Number.isNaN(v) || v < 0 || v > 1) return null;
    return { f: v };
  };
}

/**
 * NOAA NCEI U.S. Climate Normals station snow-depth climatology sampler
 * (snow-load.md fallback 1, the substitute for the credential-gated ERA5
 * primary). Grid value = deepest NCEI snow-depth threshold reached at the
 * nearest station within 0.5° (cm: 50.8 / 25.4 / 5.08 / 0 = none reached).
 * NaN (no station nearby / outside the U.S.) → null → caller's fallback 2.
 */
export function createSnowSampler(
  dir: string = HAZARD_CACHE_DIR
): ((lat: number, lon: number) => { depthCm: number } | null) | null {
  const g = loadGrid(dir, "ncei_snow_maxdepth");
  if (!g) return null;
  return (lat, lon) => {
    const cell = cellAt(g, lat, lon);
    if (!cell) return null;
    const v = valueAt(g, cell.r, cell.c);
    if (Number.isNaN(v) || v < 0) return null;
    return { depthCm: v };
  };
}

/**
 * NASA Global Landslide Catalog event sampler (landslide.md fallback 1 — the
 * SEDAC hazard layer is unreachable). Cache = a flat list of catalog event
 * lat/lon pairs; the sampler counts catalog events within 10 km of a point.
 * Returns null when the cache is absent → caller's "not assessed" fallback.
 */
export type EventMeta = {
  kind: "glc_events";
  count: number;
  source: string;
  source_url: string;
  variable: string;
  units: string;
  period: string;
  retrieved_at: string;
  notes?: string;
};

const GLC_NEAR_KM = 10;
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function createLandslideSampler(
  dir: string = HAZARD_CACHE_DIR
): ((lat: number, lon: number) => { events: number } | null) | null {
  const metaPath = join(dir, "glc_events.meta.json");
  const binPath = join(dir, "glc_events.f32");
  if (!existsSync(metaPath) || !existsSync(binPath)) return null;
  let meta: EventMeta;
  try {
    meta = JSON.parse(readFileSync(metaPath, "utf8")) as EventMeta;
  } catch {
    return null;
  }
  if (!meta || meta.kind !== "glc_events" || typeof meta.count !== "number") return null;
  let data: Float32Array;
  try {
    const buf = readFileSync(binPath);
    if (buf.byteLength < meta.count * 2 * 4) return null;
    data = new Float32Array(buf.buffer, buf.byteOffset, meta.count * 2);
  } catch {
    return null;
  }
  // 1° buckets (~111 km) — every event within 10 km lies in the point's own or
  // one of the 8 neighbouring buckets.
  const buckets = new Map<string, number[]>();
  for (let i = 0; i < meta.count; i++) {
    const lat = data[i * 2];
    const lon = data[i * 2 + 1];
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const key = `${Math.floor(lat)}|${Math.floor(lon)}`;
    const b = buckets.get(key);
    if (b) b.push(i);
    else buckets.set(key, [i]);
  }
  return (lat, lon) => {
    const r0 = Math.floor(lat);
    const c0 = Math.floor(lon);
    let n = 0;
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        const b = buckets.get(`${r0 + dr}|${c0 + dc}`);
        if (!b) continue;
        for (const i of b) {
          if (haversineKm(lat, lon, data[i * 2], data[i * 2 + 1]) <= GLC_NEAR_KM) n++;
        }
      }
    }
    return { events: n };
  };
}
