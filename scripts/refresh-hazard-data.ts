/**
 * refresh-hazard-data.ts — download + normalize public hazard datasets into
 * `.data/hazard-cache/` (gitignored). Evaluators in src/lib/scoring.ts read
 * ONLY the normalized output at scoring time; this script is the one place
 * that touches the network.
 *
 *   bun scripts/refresh-hazard-data.ts            # all datasets (skips completed steps)
 *   bun scripts/refresh-hazard-data.ts --force    # re-download everything
 *   bun scripts/refresh-hazard-data.ts --only wind|heat|fire|snow|drought|landslide
 *
 * Steps (each independently best-effort — a failure keeps that hazard's
 * documented fallback; the others still refresh):
 *   wind — NOAA NCEI IBTrACS v04r01 NA-basin list CSV → cache + SQLite ingest
 *          (src/lib/scoring.ts ensureIbtracsTracks reads the cache).
 *   heat — WorldClim v2.1 10m BIO5 (wc2.1_10m_bio.zip) → LZW-decode the
 *          single BIO5 GeoTIFF → worldclim10m_bio5.f32 + meta.
 *   fire — NASA GISS GFWED v2 (MERRA-2) 12 long-term monthly-mean FWI files
 *          (1981–2010) → per-cell mean of the top-3 calendar months
 *          (wildfire.md's monthly-granularity statistic) → gfwed_fwi_top3.f32 + meta.
 *   snow — NOAA NCEI U.S. Climate Normals 1991–2020 monthly snow-depth day
 *          counts by station → nearest-station 0.25° grid → ncei_snow_maxdepth.f32 + meta.
 *   drought — U.S. Drought Monitor REST API county percent-area in D2–D4,
 *          weekly 2000–2022, one call per state → mean F per county → Census
 *          2020 county internal points → usdm_drought_f.f32 + meta.
 *   landslide — ThinkHazard! (GFDRR) landslide hazard level per U.S. county
 *          (state report GeoJSON, one call per state) → 0.25° grid →
 *          thinkhazard_landslide.f32 + meta. Substitute source: NASA GLC and
 *          SEDAC are unreachable from this box.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { ensureIbtracsTracks } from "~/lib/scoring";
import { HAZARD_CACHE_DIR, type GridMeta } from "~/lib/hazard-cache";

const FORCE = process.argv.includes("--force");
const ONLY = (() => {
  const i = process.argv.indexOf("--only");
  const v = i >= 0 ? process.argv[i + 1] : null;
  return v === "wind" || v === "heat" || v === "fire" || v === "snow" || v === "drought" || v === "landslide"
    ? v
    : null;
})();

const done: string[] = [];
const failed: string[] = [];

async function runStep(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    done.push(name);
  } catch (err) {
    failed.push(`${name}: ${(err as Error).message}`);
    console.error(`✗ ${name}: ${(err as Error).message}`);
  }
}

async function fetchToFile(url: string, dest: string, timeoutMs = 600_000): Promise<void> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength < 1024) throw new Error(`suspiciously small payload (${buf.byteLength} B) from ${url}`);
  writeFileSync(dest, buf);
}

// ---------------------------------------------------------------------------
// Minimal ZIP reader (store + deflate entries only — enough for WorldClim)
// ---------------------------------------------------------------------------
type ZipEntry = { name: string; method: number; compressedSize: number; localOffset: number };

function zipEntries(buf: Buffer): ZipEntry[] {
  // find End Of Central Directory (signature 0x06054b50) from the tail
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66_000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: EOCD not found");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("zip: bad central directory");
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    out.push({ name, method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function zipExtract(buf: Buffer, entryName: string): Buffer {
  const e = zipEntries(buf).find((e) => e.name === entryName);
  if (!e) throw new Error(`zip: entry ${entryName} not found`);
  const p = e.localOffset;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new Error("zip: bad local header");
  const nameLen = buf.readUInt16LE(p + 26);
  const extraLen = buf.readUInt16LE(p + 28);
  const start = p + 30 + nameLen + extraLen;
  const raw = buf.subarray(start, start + e.compressedSize);
  if (e.method === 0) return Buffer.from(raw);
  if (e.method === 8) return inflateRawSync(raw);
  throw new Error(`zip: unsupported method ${e.method}`);
}

// ---------------------------------------------------------------------------
// TIFF (little-endian, strip-based) reader + LZW decoder — enough for BIO5
// ---------------------------------------------------------------------------
type TiffInfo = {
  width: number; height: number; bitsPerSample: number; compression: number;
  stripOffsets: number[]; stripByteCounts: number[];
  pixelScale: [number, number, number]; tiepoint: [number, number, number, number, number, number];
};

function parseTiff(buf: Buffer): TiffInfo {
  if (!(buf[0] === 0x49 && buf[1] === 0x49 && buf.readUInt16LE(2) === 42)) throw new Error("tiff: not little-endian TIFF");
  // TIFF field types: 1 BYTE, 2 ASCII, 3 SHORT, 4 LONG, 5 RATIONAL, 6 SBYTE,
  // 7 UNDEFINED, 8 SSHORT, 9 SLONG, 10 SRATIONAL, 11 FLOAT, 12 DOUBLE, 13 IFD.
  const typeSize: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };
  type Tag = { type: number; count: number; valueOffset: number; inline: Buffer };
  const tags = new Map<number, Tag>();
  let p = buf.readUInt32LE(4);
  const n = buf.readUInt16LE(p); p += 2;
  for (let i = 0; i < n; i++) {
    const tag = buf.readUInt16LE(p);
    const type = buf.readUInt16LE(p + 2);
    const count = buf.readUInt32LE(p + 4);
    const sz = count * (typeSize[type] ?? 1);
    if (Number.isNaN(sz)) throw new Error(`tiff: bad type ${type}`);
    if (sz <= 4) tags.set(tag, { type, count, valueOffset: 0, inline: buf.subarray(p + 8, p + 8 + sz) });
    else tags.set(tag, { type, count, valueOffset: buf.readUInt32LE(p + 8), inline: Buffer.alloc(0) });
    p += 12;
  }
  const num = (tag: number, i: number): number => {
    const t = tags.get(tag);
    if (!t) throw new Error(`tiff: tag ${tag} missing`);
    if (t.count * typeSize[t.type] <= 4) {
      if (t.type === 3) return t.inline.readUInt16LE(i * 2);
      if (t.type === 4) return t.inline.readUInt32LE(i * 4);
      return t.inline.readUInt8(i);
    }
    const off = t.valueOffset;
    if (t.type === 3) return buf.readUInt16LE(off + i * 2);
    if (t.type === 4) return buf.readUInt32LE(off + i * 4);
    if (t.type === 5) return buf.readUInt32LE(off + i * 8); // RATIONAL numerator (unused here)
    if (t.type === 12) return buf.readDoubleLE(off + i * 8);
    throw new Error(`tiff: unsupported tag type ${t.type}`);
  };
  const numArr = (tag: number): number[] => {
    const t = tags.get(tag);
    if (!t) throw new Error(`tiff: tag ${tag} missing`);
    return Array.from({ length: t.count }, (_, i) => num(tag, i));
  };
  const dbl = (tag: number, i: number): number => {
    const t = tags.get(tag)!;
    return t.type === 12 ? buf.readDoubleLE(t.valueOffset + i * 8) : num(tag, i);
  };
  return {
    width: num(0x0100, 0),
    height: num(0x0101, 0),
    bitsPerSample: num(0x0102, 0),
    compression: num(0x0103, 0),
    stripOffsets: numArr(0x0111),
    stripByteCounts: numArr(0x0117),
    pixelScale: [dbl(0x830e, 0), dbl(0x830e, 1), dbl(0x830e, 2)],
    tiepoint: [dbl(0x8482, 0), dbl(0x8482, 1), dbl(0x8482, 2), dbl(0x8482, 3), dbl(0x8482, 4), dbl(0x8482, 5)],
  };
}

/** TIFF-LZW decode with a selectable width-switch rule (early vs late change). */
function tiffLzwDecodeStrip(src: Buffer, outBytes: number, earlyChange: boolean): Buffer {
  const out = Buffer.alloc(outBytes);
  let o = 0;
  let codeWidth = 9;
  let bitPos = 0;
  let next = 258;
  const table: Uint8Array[] = [];
  const reset = (): void => {
    table.length = 0;
    for (let i = 0; i < 256; i++) table[i] = new Uint8Array([i]);
    next = 258;
    codeWidth = 9;
  };
  reset();
  let prev: Uint8Array | null = null;
  const readCode = (): number => {
    let code = 0;
    for (let b = 0; b < codeWidth; b++) {
      const byteIdx = bitPos >> 3;
      if (byteIdx >= src.byteLength) return 257;
      const bit = (src[byteIdx] >> (7 - (bitPos & 7))) & 1;
      code = (code << 1) | bit;
      bitPos++;
    }
    return code;
  };
  for (;;) {
    const code = readCode();
    if (code === 256) { reset(); prev = null; continue; }
    if (code === 257) break;
    let entry: Uint8Array;
    if (code < next && table[code]) entry = table[code];
    else if (code === next && prev) {
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev, 0);
      entry[prev.length] = prev[0];
    } else throw new Error(`lzw: bad code ${code} (next=${next})`);
    if (o + entry.length > outBytes) throw new Error("lzw: strip overflow");
    out.set(entry, o);
    o += entry.length;
    if (prev) {
      const s = new Uint8Array(prev.length + 1);
      s.set(prev, 0);
      s[prev.length] = entry[0];
      table[next++] = s;
      // TIFF writers vary by one code in when the code width grows; the caller
      // tries both rules and keeps the one that decodes the strip cleanly.
      const switchAt = earlyChange ? (1 << codeWidth) - 1 : 1 << codeWidth;
      if (next === switchAt && codeWidth < 12) codeWidth++;
    }
    prev = entry;
    if (o >= outBytes) break;
  }
  if (o !== outBytes) throw new Error(`lzw: short strip (${o}/${outBytes})`);
  return out;
}

function decodeStripAuto(src: Buffer, width: number): Buffer {
  try {
    return tiffLzwDecodeStrip(src, width, true);
  } catch {
    return tiffLzwDecodeStrip(src, width, false);
  }
}

// ---------------------------------------------------------------------------
// NetCDF-3 (classic CDF\x01 and 64-bit-offset CDF\x02) reader — enough for GFWED
// ---------------------------------------------------------------------------
type NcVar = { name: string; type: number; begin: number };
type NcFile = { dims: { name: string; size: number }[]; vars: NcVar[]; buf: Buffer };

function parseNetcdf3(buf: Buffer): NcFile {
  if (!(buf[0] === 0x43 && buf[1] === 0x44 && buf[2] === 0x46)) throw new Error("netcdf: not CDF");
  const version = buf[3]; // 1 or 2
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let p = 4;
  const u32 = (): number => { const v = dv.getUint32(p); p += 4; return v; };
  u32(); // numrecs
  const name = (): string => {
    const n = u32();
    const s = buf.toString("latin1", p, p + n);
    p += n;
    p = (p + 3) & ~3;
    return s;
  };
  const typeSize = [0, 1, 1, 2, 4, 4, 8, 8];
  const skipAttrs = (): void => {
    const t0 = u32();
    if (t0 === 0) return;
    if (t0 !== 0x0c) throw new Error(`netcdf: bad attr tag ${t0} @${p - 4}`);
    const n = u32();
    for (let i = 0; i < n; i++) {
      name();
      const t = u32();
      const ne = u32();
      p += ne * (typeSize[t] ?? 1);
      p = (p + 3) & ~3;
    }
  };
  const dims: { name: string; size: number }[] = [];
  const tag = u32();
  if (tag === 0x0a) {
    const n = u32();
    for (let i = 0; i < n; i++) dims.push({ name: name(), size: u32() });
  }
  skipAttrs();
  const vtag = u32();
  if (vtag !== 0x0b) throw new Error("netcdf: bad var tag");
  const nvars = u32();
  const vars: NcVar[] = [];
  for (let i = 0; i < nvars; i++) {
    const vn = name();
    const nd = u32();
    for (let k = 0; k < nd; k++) u32(); // dim ids (fixed layout: time × lat × lon)
    skipAttrs();
    const type = u32();
    u32(); // vsize
    const begin = version === 2 ? Number(dv.getBigUint64(p)) : u32();
    if (version === 2) p += 8;
    vars.push({ name: vn, type, begin });
  }
  return { dims, vars, buf };
}

// NetCDF-3 stores EVERYTHING big-endian (ints, floats, doubles). LE reads
// yield byte-swapped denormals — the bug that made the FWI cache unusable.
const ncDouble = (f: NcFile, v: NcVar, i: number): number => f.buf.readDoubleBE(v.begin + i * 8);
const ncFloat = (f: NcFile, v: NcVar, i: number): number => f.buf.readFloatBE(v.begin + i * 4);
// Coordinate vars may be NC_FLOAT (5) or NC_DOUBLE (6) depending on dataset
// (GFWED MERRA-2 stores lat/lon as doubles; read per the variable's own type).
const ncNum = (f: NcFile, v: NcVar, i: number): number => {
  if (v.type === 6) return ncDouble(f, v, i);
  if (v.type === 5) return ncFloat(f, v, i);
  throw new Error(`netcdf: coordinate var ${v.name} has unsupported type ${v.type} (want float/double)`);
};

// ---------------------------------------------------------------------------
// Pipeline steps
// ---------------------------------------------------------------------------
const IBTRACS_URL =
  "https://www.ncei.noaa.gov/data/international-best-track-archive-for-climate-stewardship-ibtracs/v04r01/access/csv/ibtracs.NA.list.v04r01.csv";
const WORLCLIM_URL = "https://geodata.ucdavis.edu/climate/worldclim/2_1/base/wc2.1_10m_bio.zip";
const GFWED_BASE =
  "https://portal.nccs.nasa.gov/datashare/GlobalFWI/v2.0/fwiCalcs.MERRA2/Default/MERRA2";

async function ibtracs(): Promise<void> {
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  const csv = join(HAZARD_CACHE_DIR, "ibtracs.NA.list.v04r01.csv");
  const metaPath = join(HAZARD_CACHE_DIR, "ibtracs.NA.list.v04r01.meta.json");
  if (FORCE || !existsSync(csv)) {
    console.log("wind: downloading IBTrACS NA list (~58 MB)…");
    await fetchToFile(IBTRACS_URL, csv);
  } else {
    console.log("wind: CSV already cached");
  }
  const ing = ensureIbtracsTracks();
  if (!ing.ok) throw new Error(`ingest failed: ${ing.note ?? "unknown"}`);
  writeFileSync(
    metaPath,
    JSON.stringify(
      {
        dataset: "NOAA NCEI IBTrACS v04r01 — NA basin list CSV",
        source_url: IBTRACS_URL,
        variable: "sid, season, iso_time, lat, lon, nature, USA_WIND, USA_SSHS",
        units: "lat/lon deg; wind kt; SSHS category",
        period: "1980–2023 seasons (spec window)",
        ingested_rows: ing.count,
        retrieved_at: new Date().toISOString(),
        notes: "Ingested into SQLite table ibtracs_tracks by ensureIbtracsTracks().",
      },
      null,
      2
    )
  );
  console.log(`wind: ingested ${ing.count} track points`);
}

async function worldclim(): Promise<void> {
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  const zipPath = join(HAZARD_CACHE_DIR, "wc2.1_10m_bio.zip");
  const f32Path = join(HAZARD_CACHE_DIR, "worldclim10m_bio5.f32");
  const metaPath = join(HAZARD_CACHE_DIR, "worldclim10m_bio5.meta.json");
  if (existsSync(f32Path) && !FORCE) {
    console.log("heat: BIO5 cache already present");
    return;
  }
  if (FORCE || !existsSync(zipPath)) {
    console.log("heat: downloading WorldClim 2.1 10m bio zip (~50 MB)…");
    await fetchToFile(WORLCLIM_URL, zipPath);
  }
  const zip = readFileSync(zipPath);
  const tif = zipExtract(zip, "wc2.1_10m_bio_5.tif");
  const info = parseTiff(tif);
  if (info.compression !== 5) throw new Error(`tiff: unexpected compression ${info.compression}`);
  if (info.bitsPerSample !== 32) throw new Error(`tiff: unexpected bits/sample ${info.bitsPerSample}`);
  // (StripByteCounts is the COMPRESSED size per strip — it does not tile the
  // raster; correctness is checked by the land-fraction sanity check below.)
  const grid = Buffer.alloc(info.width * info.height * 4);
  for (let s = 0; s < info.stripOffsets.length; s++) {
    const strip = decodeStripAuto(
      tif.subarray(info.stripOffsets[s], info.stripOffsets[s] + info.stripByteCounts[s]),
      info.width * 4
    );
    strip.copy(grid, s * info.width * 4);
  }
  const f = new Float32Array(grid.buffer, grid.byteOffset, info.width * info.height);
  let land = 0;
  for (let i = 0; i < f.length; i++) if (!Number.isNaN(f[i]) && Math.abs(f[i]) < 1e30) land++;
  if (land < f.length * 0.2) throw new Error(`heat: only ${(100 * land) / f.length}% valid cells — decode likely wrong`);
  // WorldClim ocean nodata is -3.4e38 (not NaN): normalize it to NaN so the
  // samplers' missing-value logic is uniform.
  for (let i = 0; i < f.length; i++) if (Math.abs(f[i]) >= 1e30) f[i] = NaN;
  // orientation: ModelTiepoint maps raster (0,0) → (lon -180, lat 90); row 0 is 90°N
  const dLon = info.pixelScale[0];
  const dLat = -info.pixelScale[1];
  const meta: GridMeta = {
    kind: "worldclim_bio5",
    nx: info.width,
    ny: info.height,
    lon0: info.tiepoint[3] + dLon / 2,
    lat0: info.tiepoint[4] + dLat / 2,
    dLon,
    dLat,
    source: "WorldClim v2.1 BIO5 (Fick & Hijmans 2017), 10 arc-min",
    source_url: WORLCLIM_URL,
    variable: "BIO5 — max temperature of warmest month",
    units: "°C",
    period: "1970–2000 climatology",
    retrieved_at: new Date().toISOString(),
    notes: "Extracted from wc2.1_10m_bio.zip (BIO5 only); LZW-decoded; NaN = ocean.",
  };
  writeFileSync(f32Path, grid);
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  console.log(`heat: BIO5 grid ${info.width}×${info.height}, ${land} land cells`);
}

async function gfwed(): Promise<void> {
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  const f32Path = join(HAZARD_CACHE_DIR, "gfwed_fwi_top3.f32");
  const metaPath = join(HAZARD_CACHE_DIR, "gfwed_fwi_top3.meta.json");
  if (existsSync(f32Path) && !FORCE) {
    console.log("fire: FWI cache already present");
    return;
  }
  const monthly: Float32Array[] = [];
  let nx = 0, ny = 0, lon0 = 0, lat0 = 0, dLon = 0, dLat = 0;
  for (let mm = 1; mm <= 12; mm++) {
    const mmS = String(mm).padStart(2, "0");
    const fname = `FWI.MERRA2.LongTermMean.Default.1981.2010.${mmS}.nc`;
    const local = join(HAZARD_CACHE_DIR, fname);
    if (FORCE || !existsSync(local)) {
      console.log(`fire: downloading GFWED LTM ${mmS}…`);
      await fetchToFile(`${GFWED_BASE}/${fname}`, local);
    }
    const nc = parseNetcdf3(readFileSync(local));
    const fwiVar = nc.vars.find((v) => v.name === "MERRA2_FWI");
    const latVar = nc.vars.find((v) => v.name === "lat");
    const lonVar = nc.vars.find((v) => v.name === "lon");
    if (!fwiVar || !latVar || !lonVar) throw new Error(`netcdf: variables missing in ${fname}`);
    const nLat = nc.dims.find((d) => d.name === "lat")!.size;
    const nLon = nc.dims.find((d) => d.name === "lon")!.size;
    if (nx === 0) {
      nx = nLon; ny = nLat;
      lon0 = ncNum(nc, lonVar, 0);
      lat0 = ncNum(nc, latVar, 0);
      dLon = ncNum(nc, lonVar, 1) - lon0;
      dLat = ncNum(nc, latVar, 1) - lat0;
      // Loud guards: a garbage coordinate read must fail the run, never
      // silently produce an unusable meta (all cells then sample null).
      const badLon = !Number.isFinite(lon0) || Math.abs(lon0) > 180 || Math.abs(dLon) < 1e-6 || Math.abs(dLon) > 10;
      const badLat = !Number.isFinite(lat0) || Math.abs(lat0) > 90 || Math.abs(dLat) < 1e-6 || Math.abs(dLat) > 10;
      if (badLon || badLat) {
        throw new Error(
          `netcdf: implausible grid coords in ${fname} (lon0=${lon0} dLon=${dLon} lat0=${lat0} dLat=${dLat}) — check coordinate var type`
        );
      }
    } else if (nx !== nLon || ny !== nLat) throw new Error("netcdf: grid changed between months");
    const g = new Float32Array(nLon * nLat);
    for (let i = 0; i < g.length; i++) g[i] = ncFloat(nc, fwiVar, i);
    monthly.push(g);
  }
  // per-cell: mean of the top-3 calendar-month long-term means — wildfire.md's
  // monthly-granularity statistic ("mean of the top-3 monthly means").
  const out = new Float32Array(nx * ny);
  for (let i = 0; i < out.length; i++) {
    const v = monthly.map((m) => m[i]);
    if (Number.isNaN(v[0])) { out[i] = NaN; continue; }
    v.sort((a, b) => b - a);
    out[i] = (v[0] + v[1] + v[2]) / 3;
  }
  const meta: GridMeta = {
    kind: "gfwed_fwi_top3",
    nx,
    ny,
    lon0,
    lat0,
    dLon,
    dLat,
    source: "NASA GISS GFWED v2 (MERRA-2 forcing) long-term monthly-mean FWI, 1981–2010",
    source_url: `${GFWED_BASE}/FWI.MERRA2.LongTermMean.Default.1981.2010.<MM>.nc`,
    variable: "MERRA2_FWI (monthly mean), per-cell mean of top-3 calendar months",
    units: "FWI (Canadian Fire Weather Index)",
    period: "1981–2010",
    retrieved_at: new Date().toISOString(),
    notes:
      "0.625° lon × 0.5° lat native MERRA-2 grid (spec described the 0.25° GPCP-era grid). " +
      "Monthly-mean climatology per wildfire.md fallback granularity, not the preferred daily p90 — biased LOW; scored with NRCan FWI danger classes.",
  };
  writeFileSync(f32Path, Buffer.from(out.buffer, out.byteOffset, out.byteLength));
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  let valid = 0;
  for (let i = 0; i < out.length; i++) if (!Number.isNaN(out[i])) valid++;
  console.log(`fire: FWI peak-season grid ${nx}×${ny}, ${valid} valid cells`);
}

// ---------------------------------------------------------------------------
// SNOW_LOAD — NOAA NCEI U.S. Climate Normals 1991–2020 (snow-load.md fallback 1)
// ---------------------------------------------------------------------------
const NCEI_SNOW_ARCHIVE =
  "https://www.ncei.noaa.gov/data/normals-monthly/1991-2020/archive/us-climate-normals_1991-2020_v1.0.1_monthly_precipitation_by-variable_c20230404.tar.gz";

/** Minimal tar (ustar) walker — enough to pull the two files we need out of the NCEI archive. */
function tarEntries(buf: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  let p = 0;
  while (p + 512 <= buf.byteLength) {
    const nameEnd = buf.indexOf(0, p);
    const name = buf.toString("utf8", p, nameEnd > p && nameEnd < p + 100 ? nameEnd : p + 100);
    if (!name) break;
    const sizeField = buf.toString("utf8", p + 124, p + 136).replace(/\0.*$/, "").trim();
    const size = parseInt(sizeField || "0", 8);
    if (!Number.isFinite(size) || size < 0) break;
    const data = buf.subarray(p + 512, p + 512 + size);
    out.set(name.replace(/^\.\//, ""), data);
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

async function nceiSnow(): Promise<void> {
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  const f32Path = join(HAZARD_CACHE_DIR, "ncei_snow_maxdepth.f32");
  const metaPath = join(HAZARD_CACHE_DIR, "ncei_snow_maxdepth.meta.json");
  if (existsSync(f32Path) && !FORCE) {
    console.log("snow: NCEI cache already present");
    return;
  }
  const tarPath = join(HAZARD_CACHE_DIR, "ncei_normals_monthly_precip_1991-2020.tar.gz");
  if (FORCE || !existsSync(tarPath)) {
    console.log("snow: downloading NCEI 1991–2020 monthly normals archive (~21 MB)…");
    await fetchToFile(NCEI_SNOW_ARCHIVE, tarPath);
  }
  const entries = tarEntries(gunzipSync(readFileSync(tarPath)));
  const findEntry = (suffix: string): Buffer => {
    for (const [n, d] of entries) if (n.endsWith(suffix)) return d;
    throw new Error(`ncei: ${suffix} not found in archive`);
  };
  // station inventory: GHCN id, lat, lon, elev, name…
  const stations = new Map<string, { lat: number; lon: number }>();
  for (const line of findEntry("mly_inventory_30yr.txt").toString("utf8").split("\n")) {
    const t = line.trim().split(/\s+/);
    if (t.length < 3) continue;
    const lat = parseFloat(t[1]);
    const lon = parseFloat(t[2]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    stations.set(t[0], { lat, lon });
  }
  // monthly snow-depth day counts at NCEI's own thresholds (inches): ≥2 in,
  // ≥10 in, ≥20 in. "Deepest threshold reached in any month" → band lower bound.
  const csv = findEntry("mly-snwd-avgnds-custom-30yr.csv").toString("utf8").split("\n");
  const head = csv[0].split(",");
  const col = (name: string): number => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`ncei: column ${name} missing`);
    return i;
  };
  const iId = col("GHCN_ID");
  const i2 = col("MLY-SNWD-AVGNDS-GE002WI");
  const i10 = col("MLY-SNWD-AVGNDS-GE010WI");
  const i20 = col("MLY-SNWD-AVGNDS-GE020WI");
  const deepest = new Map<string, number>(); // cm
  for (let r = 1; r < csv.length; r++) {
    const line = csv[r];
    if (!line) continue;
    const f = line.split(",");
    const id = f[iId];
    if (!id) continue;
    const v2 = parseFloat(f[i2]);
    const v10 = parseFloat(f[i10]);
    const v20 = parseFloat(f[i20]);
    let d = deepest.get(id) ?? 0;
    if (v20 > 0) d = Math.max(d, 50.8);
    else if (v10 > 0) d = Math.max(d, 25.4);
    else if (v2 > 0) d = Math.max(d, 5.08);
    deepest.set(id, d);
  }
  // Rasterize onto a 0.25° grid over the U.S. station footprint (CONUS + AK + HI):
  // each cell takes the nearest station within 0.5° (~55 km); NaN otherwise.
  const NX = 425, NY = 217, LON0 = -170, LAT0 = 72, STEP = 0.25;
  const grid = new Float32Array(NX * NY).fill(NaN);
  const buckets = new Map<string, { lat: number; lon: number; d: number }[]>();
  let withSnow = 0;
  for (const [id, d] of deepest) {
    const st = stations.get(id);
    if (!st) continue;
    if (st.lat < 18 || st.lat > 72 || st.lon < -170 || st.lon > -64) continue;
    const key = `${Math.floor((st.lat - 18) / STEP)}|${Math.floor((st.lon + 170) / STEP)}`;
    const b = buckets.get(key);
    if (b) b.push({ lat: st.lat, lon: st.lon, d });
    else buckets.set(key, [{ lat: st.lat, lon: st.lon, d }]);
    if (d > 0) withSnow++;
  }
  for (let r = 0; r < NY; r++) {
    const lat = LAT0 - r * STEP;
    for (let c = 0; c < NX; c++) {
      const lon = LON0 + c * STEP;
      const br = Math.floor((lat - 18) / STEP);
      const bc = Math.floor((lon + 170) / STEP);
      let best: { d: number; dist2: number } | null = null;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const b = buckets.get(`${br + dr}|${bc + dc}`);
          if (!b) continue;
          for (const s of b) {
            const dLat = Math.abs(s.lat - lat);
            const dLon = Math.abs(s.lon - lon);
            if (dLat > 0.5 || dLon > 0.5) continue;
            const dist2 = dLat * dLat + dLon * dLon;
            if (!best || dist2 < best.dist2) best = { d: s.d, dist2 };
          }
        }
      }
      if (best) grid[r * NX + c] = best.d;
    }
  }
  const meta: GridMeta = {
    kind: "ncei_snow",
    nx: NX,
    ny: NY,
    lon0: LON0,
    lat0: LAT0,
    dLon: STEP,
    dLat: -STEP,
    source: "NOAA NCEI U.S. Climate Normals 1991–2020 — monthly snow-depth day counts by station",
    source_url: NCEI_SNOW_ARCHIVE,
    variable: "deepest NCEI snow-depth threshold reached in any month (GE002WI→5.08 cm, GE010WI→25.4 cm, GE020WI→50.8 cm)",
    units: "cm",
    period: "1991–2020",
    retrieved_at: new Date().toISOString(),
    notes:
      "snow-load.md fallback 1 (ERA5 primary needs a CDS API token). Station climatology tiled on a 0.25° grid by nearest station within 0.5°; " +
      "NaN = no station nearby / outside the U.S. Always scored low_confidence; proxy cannot exceed band 4.",
  };
  writeFileSync(f32Path, Buffer.from(grid.buffer, grid.byteOffset, grid.byteLength));
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  let valid = 0;
  for (let i = 0; i < grid.length; i++) if (!Number.isNaN(grid[i])) valid++;
  console.log(`snow: ${stations.size} stations, ${deepest.size} with snow stats (${withSnow} reaching ≥2 in), ${valid} grid cells`);
}

// ---------------------------------------------------------------------------
// DROUGHT — U.S. Drought Monitor county percent-area D2–D4 (drought.md fallback 1)
// ---------------------------------------------------------------------------
const USDM_BASE =
  "https://usdmdataservices.unl.edu/api/CountyStatistics/GetDroughtSeverityStatisticsByAreaPercent";
const USDM_START = "01/01/2000";
const USDM_END = "12/31/2022";
const GAZETTEER_URL =
  "https://www2.census.gov/geo/docs/maps-data/data/gazetteer/2020_Gazetteer/2020_Gaz_counties_national.zip";
// 50 states + DC + PR: one USDM call per state returns every county of that state.
const USDM_STATES =
  "AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA PR RI SC SD TN TX UT VT VA WA WV WI WY".split(
    " "
  );
// Shared U.S. raster footprint for the US-only hazard caches (snow, drought, landslide).
const US_NX = 425;
const US_NY = 217;
const US_LON0 = -170;
const US_LAT0 = 72;
const US_STEP = 0.25;

async function usdmDrought(): Promise<void> {
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  const f32Path = join(HAZARD_CACHE_DIR, "usdm_drought_f.f32");
  const metaPath = join(HAZARD_CACHE_DIR, "usdm_drought_f.meta.json");
  if (existsSync(f32Path) && !FORCE) {
    console.log("drought: USDM cache already present");
    return;
  }
  // County FIPS → internal point (Census 2020 Gazetteer).
  const gazPath = join(HAZARD_CACHE_DIR, "2020_Gaz_counties_national.zip");
  if (FORCE || !existsSync(gazPath)) {
    console.log("drought: downloading Census 2020 county gazetteer (~140 KB)…");
    await fetchToFile(GAZETTEER_URL, gazPath);
  }
  const gazTxt = zipExtract(readFileSync(gazPath), "2020_Gaz_counties_national.txt").toString("utf8");
  const counties = new Map<string, { lat: number; lon: number }>();
  for (const line of gazTxt.split("\n").slice(1)) {
    const f = line.split("\t");
    if (f.length < 10) continue;
    const fips = f[1].trim();
    const lat = parseFloat(f[8]);
    const lon = parseFloat(f[9]);
    if (!/^\d{5}$/.test(fips) || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    counties.set(fips, { lat, lon });
  }
  if (counties.size < 3000) throw new Error(`drought: gazetteer parse got only ${counties.size} counties`);
  // USDM weekly rows: accumulate the D2 column (USDM columns are cumulative —
  // "D2" IS the percent area in D2–D4) / 100 per county. Raw weekly rows are
  // never retained. F = mean over all weekly maps 2000–2022.
  const acc = new Map<string, { sum: number; n: number }>();
  for (const st of USDM_STATES) {
    const url = `${USDM_BASE}?aoi=${st}&startdate=${USDM_START}&enddate=${USDM_END}&statisticsType=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(600_000) });
    if (!res.ok) throw new Error(`drought: HTTP ${res.status} for aoi=${st}`);
    const lines = (await res.text()).split("\n");
    const head = lines[0].split(",");
    const col = (name: string): number => {
      const i = head.indexOf(name);
      if (i < 0) throw new Error(`drought: column ${name} missing for aoi=${st}`);
      return i;
    };
    const iFips = col("FIPS");
    const iD2 = col("D2");
    let rows = 0;
    for (let r = 1; r < lines.length; r++) {
      const line = lines[r].trim();
      if (!line) continue;
      const f = line.split(",");
      const fips = f[iFips];
      if (!fips) continue;
      const d2 = parseFloat(f[iD2]);
      if (!Number.isFinite(d2)) continue;
      const a = acc.get(fips);
      if (a) {
        a.sum += d2 / 100;
        a.n += 1;
      } else {
        acc.set(fips, { sum: d2 / 100, n: 1 });
      }
      rows++;
    }
    console.log(`drought: ${st} ${rows} weekly rows`);
  }
  // Rasterize onto the 0.25° U.S. grid: each cell takes the F of the nearest
  // county internal point within 1.0°; NaN otherwise (outside the U.S.).
  const pts: { lat: number; lon: number; f: number }[] = [];
  for (const [fips, c] of counties) {
    const a = acc.get(fips);
    if (!a || a.n === 0) continue;
    if (c.lat < 18 || c.lat > 72 || c.lon < -170 || c.lon > -64) continue;
    pts.push({ lat: c.lat, lon: c.lon, f: Math.min(1, Math.max(0, a.sum / a.n)) });
  }
  if (pts.length < 2500) throw new Error(`drought: only ${pts.length} counties matched USDM rows`);
  const buckets = new Map<string, { lat: number; lon: number; f: number }[]>();
  for (const p of pts) {
    const key = `${Math.floor((p.lat - 18) / US_STEP)}|${Math.floor((p.lon + 170) / US_STEP)}`;
    const b = buckets.get(key);
    if (b) b.push(p);
    else buckets.set(key, [p]);
  }
  const grid = new Float32Array(US_NX * US_NY).fill(NaN);
  const REACH = 1.0;
  const SPAN = Math.ceil(REACH / US_STEP);
  for (let r = 0; r < US_NY; r++) {
    const lat = US_LAT0 - r * US_STEP;
    for (let c = 0; c < US_NX; c++) {
      const lon = US_LON0 + c * US_STEP;
      const br = Math.floor((lat - 18) / US_STEP);
      const bc = Math.floor((lon + 170) / US_STEP);
      let best: { f: number; dist2: number } | null = null;
      for (let dr = -SPAN; dr <= SPAN; dr++) {
        for (let dc = -SPAN; dc <= SPAN; dc++) {
          const b = buckets.get(`${br + dr}|${bc + dc}`);
          if (!b) continue;
          for (const p of b) {
            const dLat = Math.abs(p.lat - lat);
            const dLon = Math.abs(p.lon - lon);
            if (dLat > REACH || dLon > REACH) continue;
            const dist2 = dLat * dLat + dLon * dLon;
            if (!best || dist2 < best.dist2) best = { f: p.f, dist2 };
          }
        }
      }
      if (best) grid[r * US_NX + c] = best.f;
    }
  }
  const meta: GridMeta = {
    kind: "usdm_drought",
    nx: US_NX,
    ny: US_NY,
    lon0: US_LON0,
    lat0: US_LAT0,
    dLon: US_STEP,
    dLat: -US_STEP,
    source: "U.S. Drought Monitor (Univ. of Nebraska-Lincoln / NOAA / USDA) — county percent-area in D2–D4, weekly 2000–2022",
    source_url: `${USDM_BASE}?aoi=<STATE>&startdate=01/01/2000&enddate=12/31/2022&statisticsType=1`,
    variable: "F — mean share (0–1) of county area in D2–D4 over all weekly USDM maps 2000–2022",
    units: "fraction 0–1",
    period: "2000-01-04 to 2022-12-27 (weekly USDM maps)",
    retrieved_at: new Date().toISOString(),
    notes:
      "drought.md fallback 1 (SPEI-GDM primary unreachable from deployment box). County F = mean of the USDM D2 column " +
      "(cumulative percent area in D2–D4)/100 over every weekly map 2000–2022; county internal points from the Census " +
      "2020 Gazetteer; 0.25° grid cell = nearest county internal point within 1.0°; NaN = outside the U.S. / no county nearby. " +
      "Always scored low_confidence; U.S.-only county-level substitution.",
  };
  writeFileSync(f32Path, Buffer.from(grid.buffer, grid.byteOffset, grid.byteLength));
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  let valid = 0;
  for (let i = 0; i < grid.length; i++) if (!Number.isNaN(grid[i])) valid++;
  console.log(`drought: ${pts.length} counties with USDM rows, ${valid} grid cells`);
}

// ---------------------------------------------------------------------------
// LANDSLIDE — ThinkHazard! (GFDRR) landslide hazard level per U.S. county
// (substitute source: NASA GLC + SEDAC are unreachable from this box)
// ---------------------------------------------------------------------------
const TH_BASE = "https://thinkhazard.org";
const TH_UA = "ClimaScope-hazard-refresh/1.0";
const TH_STATES = [
  "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware",
  "District of Columbia", "Florida", "Georgia", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa",
  "Kansas", "Kentucky", "Louisiana", "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota",
  "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada", "New Hampshire", "New Jersey",
  "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon",
  "Pennsylvania", "Puerto Rico", "Rhode Island", "South Carolina", "South Dakota", "Tennessee",
  "Texas", "Utah", "Vermont", "Virginia", "Washington", "West Virginia", "Wisconsin", "Wyoming",
];
// ThinkHazard's 4-level qualitative scale → landslide.md banding (rank 1–4).
const TH_LEVEL_RANK: Record<string, number> = { VLO: 1, LOW: 2, MED: 3, HIG: 4 };
const MERC_R = 6378137;

type LatLonPoly = { outer: number[][]; holes: number[][][] };
type ThFeature = {
  name: string;
  level: number;
  isParent: boolean;
  bbox: [number, number, number, number];
  polys: LatLonPoly[];
};

/** GeoJSON geometry (Web Mercator, EPSG:3857) → lon/lat polygons. */
function geometryToPolys(geom: { type: string; coordinates: unknown }): LatLonPoly[] {
  const conv = (pt: number[]): number[] => [
    (pt[0] / MERC_R) * (180 / Math.PI),
    (2 * Math.atan(Math.exp(pt[1] / MERC_R)) - Math.PI / 2) * (180 / Math.PI),
  ];
  const polys: LatLonPoly[] = [];
  const addPolygon = (rings: number[][][]): void => {
    if (!rings || rings.length === 0) return;
    polys.push({ outer: rings[0].map(conv), holes: rings.slice(1).map((h) => h.map(conv)) });
  };
  if (geom.type === "Polygon") addPolygon(geom.coordinates as number[][][]);
  else if (geom.type === "MultiPolygon") for (const p of geom.coordinates as number[][][][]) addPolygon(p);
  return polys;
}

function pointInRing(lon: number, lat: number, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function pointInFeature(lon: number, lat: number, f: ThFeature): boolean {
  if (lon < f.bbox[0] || lon > f.bbox[2] || lat < f.bbox[1] || lat > f.bbox[3]) return false;
  for (const p of f.polys) {
    if (!pointInRing(lon, lat, p.outer)) continue;
    let inHole = false;
    for (const h of p.holes) if (pointInRing(lon, lat, h)) inHole = true;
    if (!inHole) return true;
  }
  return false;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function thinkhazardStateCode(name: string): Promise<number | null> {
  const res = await fetch(`${TH_BASE}/en/administrativedivision?q=${encodeURIComponent(name)}`, {
    headers: { "User-Agent": TH_UA },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`thinkhazard search HTTP ${res.status} for ${name}`);
  const j = (await res.json()) as {
    data?: { code: number; admin0?: string; admin1?: string; admin2?: string }[];
  };
  const hit = (j.data ?? []).find(
    (r) =>
      r.admin2 == null &&
      ((r.admin0 === "United States of America" && r.admin1 === name) ||
        (name === "Puerto Rico" && r.admin0 === "Puerto Rico (U.S.)"))
  );
  return hit ? hit.code : null;
}

async function thinkhazardLandslide(): Promise<void> {
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  const f32Path = join(HAZARD_CACHE_DIR, "thinkhazard_landslide.f32");
  const metaPath = join(HAZARD_CACHE_DIR, "thinkhazard_landslide.meta.json");
  if (existsSync(f32Path) && !FORCE) {
    console.log("landslide: ThinkHazard cache already present");
    return;
  }
  // One request per state: /en/report/{code}/LS.geojson returns the state AND
  // its county-level divisions, each with its own landslide hazard level.
  const features: ThFeature[] = [];
  const stateCodes: Record<string, number> = {};
  const missing: string[] = [];
  let requests = 0;
  for (const name of TH_STATES) {
    const code = await thinkhazardStateCode(name);
    requests++;
    await sleep(80);
    if (code == null) {
      missing.push(name);
      continue;
    }
    stateCodes[name] = code;
    const res = await fetch(`${TH_BASE}/en/report/${code}/LS.geojson`, {
      headers: { "User-Agent": TH_UA },
      signal: AbortSignal.timeout(120_000),
    });
    requests++;
    await sleep(80);
    if (!res.ok) throw new Error(`thinkhazard geojson HTTP ${res.status} for ${name} (${code})`);
    const j = (await res.json()) as {
      features?: { properties?: Record<string, unknown>; geometry?: { type: string; coordinates: unknown } }[];
    };
    let added = 0;
    for (const ft of j.features ?? []) {
      const props = ft.properties ?? {};
      const rank = TH_LEVEL_RANK[String(props.hazardLevelMnemonic ?? "")];
      if (!rank || !ft.geometry) continue;
      const polys = geometryToPolys(ft.geometry);
      if (polys.length === 0) continue;
      let minLon = 180, maxLon = -180, minLat = 90, maxLat = -90;
      for (const p of polys)
        for (const [x, y] of p.outer) {
          if (x < minLon) minLon = x;
          if (x > maxLon) maxLon = x;
          if (y < minLat) minLat = y;
          if (y > maxLat) maxLat = y;
        }
      features.push({
        name: String(props.name ?? ""),
        level: rank,
        isParent: Number(props.code) === code,
        bbox: [minLon, minLat, maxLon, maxLat],
        polys,
      });
      added++;
    }
    console.log(`landslide: ${name} (${code}) → ${added} division features`);
  }
  if (missing.length > 3) throw new Error(`landslide: could not resolve ${missing.length} states: ${missing.join(", ")}`);
  if (features.length < 500) throw new Error(`landslide: only ${features.length} division features parsed`);
  // County features first, parent-state features last (fallback where a county
  // has no ThinkHazard level).
  const ordered = features.filter((f) => !f.isParent).concat(features.filter((f) => f.isParent));
  const grid = new Float32Array(US_NX * US_NY).fill(NaN);
  for (let r = 0; r < US_NY; r++) {
    const lat = US_LAT0 - r * US_STEP;
    for (let c = 0; c < US_NX; c++) {
      const lon = US_LON0 + c * US_STEP;
      for (const f of ordered) {
        if (pointInFeature(lon, lat, f)) {
          grid[r * US_NX + c] = f.level;
          break;
        }
      }
    }
  }
  const meta: GridMeta = {
    kind: "thinkhazard_landslide",
    nx: US_NX,
    ny: US_NY,
    lon0: US_LON0,
    lat0: US_LAT0,
    dLon: US_STEP,
    dLat: -US_STEP,
    source: "ThinkHazard! (GFDRR) landslide hazard level per U.S. county (admin divisions)",
    source_url: `${TH_BASE}/en/report/<state-code>/LS.geojson`,
    variable: "ThinkHazard landslide hazard level rank: VLO→1, LOW→2, MED→3, HIG→4",
    units: "level rank 1–4",
    period: "ThinkHazard! static assessment (current on site at retrieval)",
    retrieved_at: new Date().toISOString(),
    notes:
      "GLC unreachable from deployment box; ThinkHazard (GFDRR) level used as the substitute source (landslide.md lists " +
      "ThinkHazard as an optional cross-check; the SEDAC primary and the NASA GLC export are unreachable). County-level " +
      "divisions where ThinkHazard has them, else the state feature. 0.25° grid cell = containing division polygon; " +
      "NaN = outside the U.S. / no ThinkHazard level. 4-level qualitative scale ⇒ cannot reach band 5. Always scored low_confidence.",
  };
  writeFileSync(f32Path, Buffer.from(grid.buffer, grid.byteOffset, grid.byteLength));
  writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  let valid = 0;
  for (let i = 0; i < grid.length; i++) if (!Number.isNaN(grid[i])) valid++;
  console.log(
    `landslide: ${features.length} division features from ${Object.keys(stateCodes).length} states (${requests} requests; missing: ${missing.join(", ") || "none"}), ${valid} grid cells`
  );
}

async function main(): Promise<void> {
  console.log(`hazard cache → ${HAZARD_CACHE_DIR}`);
  mkdirSync(HAZARD_CACHE_DIR, { recursive: true });
  if (!ONLY || ONLY === "wind") await runStep("wind", ibtracs);
  if (!ONLY || ONLY === "heat") await runStep("heat", worldclim);
  if (!ONLY || ONLY === "fire") await runStep("fire", gfwed);
  if (!ONLY || ONLY === "snow") await runStep("snow", nceiSnow);
  if (!ONLY || ONLY === "drought") await runStep("drought", usdmDrought);
  if (!ONLY || ONLY === "landslide") await runStep("landslide", thinkhazardLandslide);
  console.log(`done: ${done.join(", ") || "none"}${failed.length ? `; FAILED: ${failed.join("; ")}` : ""}`);
  if (failed.length) process.exitCode = 2;
}

await main();
