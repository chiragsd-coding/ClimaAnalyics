/**
 * Scoring engine unit tests + demo-area validation run.
 *
 *   bun scripts/scoring-test.ts           # unit tests (COMBINATION_RULE §6 A–E etc.)
 *   bun scripts/scoring-test.ts --demo    # + run the seeded Miami demo area analysis
 *
 * Exits non-zero on any failed assertion.
 */
import { join } from "node:path";
import { db, type AnalysisRow } from "~/lib/db";
import {
  combine,
  WEIGHTS,
  APPLICABILITY,
  ALL_HAZARDS,
  FORMULA_VERSION,
  runAnalysisForArea,
  cacheSrtmTile,
  ensureIbtracsTracks,
  evaluateStructure,
  type EvaluatedDimension,
  type StructureLayers,
} from "~/lib/scoring";
import {
  createBio5Sampler,
  createDroughtSampler,
  createFwiSampler,
  createLandslideSampler,
  createSnowSampler,
} from "~/lib/hazard-cache";

let failures = 0;
function check(name: string, got: unknown, want: unknown, tol = 1e-6): void {
  const ok =
    typeof want === "number" && typeof got === "number"
      ? Math.abs((got as number) - (want as number)) <= tol
      : got === want;
  if (!ok) {
    failures++;
    console.error(`  FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
  } else {
    console.log(`  ok   ${name}`);
  }
}

function dim(d: string, s: number | null, missing: boolean, w: Record<string, unknown>): EvaluatedDimension {
  return {
    d: d as EvaluatedDimension["d"],
    score: s,
    missing,
    low_confidence: missing,
    coverage_ok: !missing,
    dataset: "test",
    resolution_km: 1,
    attribution: "test",
  };
}

// -- weight table integrity ---------------------------------------------------
for (const c of Object.keys(APPLICABILITY)) {
  const sum = Object.entries(WEIGHTS[c] as Record<string, number>).reduce((a, [, v]) => a + v, 0);
  check(`weights sum to 1 (${c})`, sum, 1);
  const app = APPLICABILITY[c].slice().sort();
  const wkeys = Object.keys(WEIGHTS[c]).sort();
  check(`applicability == weight keys (${c})`, JSON.stringify(app), JSON.stringify(wkeys));
}

// -- COMBINATION_RULE.md §6 worked examples (hard assertions) -----------------
console.log("combination-rule examples A–E:");
{
  const A = combine(
    "tropical",
    ["FLOOD", "CYCLONE_WIND", "EXTREME_HEAT", "WILDFIRE", "STORM_SURGE"].map((d) =>
      dim(d, { FLOOD: 4, CYCLONE_WIND: 5, EXTREME_HEAT: 3, WILDFIRE: 1, STORM_SURGE: 5 }[d], false, {})
    )
  );
  check("A: R = 5", A.R, 5);
  check("A: blend = 4.7375", A.blend, 0.65 * 5 + 0.35 * 4.25);
  check("A: dominant CYCLONE_WIND", A.dominant, "CYCLONE_WIND");

  const B = combine(
    "tropical",
    ["FLOOD", "CYCLONE_WIND", "EXTREME_HEAT", "WILDFIRE", "STORM_SURGE"].map((d) =>
      dim(d, { FLOOD: 2, CYCLONE_WIND: 2, EXTREME_HEAT: 3, WILDFIRE: 1, STORM_SURGE: 1 }[d], false, {})
    )
  );
  check("B: R = 3", B.R, 3);
  check("B: blend = 2.5975", B.blend, 2.5975);
  check("B: dominant EXTREME_HEAT", B.dominant, "EXTREME_HEAT");

  const C = combine(
    "alpine",
    ["SNOW_LOAD", "LANDSLIDE", "WILDFIRE", "FLOOD"].map((d) =>
      dim(d, { SNOW_LOAD: 5, LANDSLIDE: 3, WILDFIRE: 2, FLOOD: 2 }[d], false, {})
    )
  );
  check("C: R = 4 (guard applied)", C.R, 4);
  check("C: blend = 4.4575", C.blend, 4.4575);
  check("C: dominant SNOW_LOAD", C.dominant, "SNOW_LOAD");

  const D = combine(
    "monsoon",
    ["FLOOD", "CYCLONE_WIND", "EXTREME_HEAT", "DROUGHT", "LANDSLIDE"].map((d) =>
      dim(d, { FLOOD: 4, CYCLONE_WIND: 1, EXTREME_HEAT: 3, DROUGHT: 2, LANDSLIDE: 1 }[d], false, {})
    )
  );
  check("D: R = 3", D.R, 3);
  check("D: blend = 3.4925", D.blend, 3.4925);
  check("D: dominant FLOOD", D.dominant, "FLOOD");

  // E: arid with DROUGHT missing → weights renormalised to 0.4286 / 0.2857 / 0.2857
  const E = combine(
    "arid",
    [
      dim("EXTREME_HEAT", 4, false, {}),
      dim("WILDFIRE", 3, false, {}),
      dim("FLOOD", 1, false, {}),
      dim("DROUGHT", null, true, {}),
    ]
  );
  check("E: R = 4", E.R, 4);
  check("E: blend ≈ 3.6", E.blend, 3.6, 0.01);
  check("E: dominant EXTREME_HEAT", E.dominant, "EXTREME_HEAT");

  // safety guard knock-on: 5 anywhere forces ≥ 4 even with green others
  const G = combine(
    "continental",
    ["FLOOD", "EXTREME_HEAT", "WILDFIRE", "SNOW_LOAD"].map((d) =>
      dim(d, { FLOOD: 1, EXTREME_HEAT: 1, WILDFIRE: 1, SNOW_LOAD: 5 }[d], false, {})
    )
  );
  check("guard: s=5 → R ≥ 4", G.R, 4);
  check("guard: dominant SNOW_LOAD", G.dominant, "SNOW_LOAD");

  // determinism
  const again = combine("tropical", [
    dim("FLOOD", 4, false, {}),
    dim("CYCLONE_WIND", 5, false, {}),
    dim("EXTREME_HEAT", 3, false, {}),
    dim("WILDFIRE", 1, false, {}),
    dim("STORM_SURGE", 5, false, {}),
  ]);
  check("determinism: identical inputs → identical R/blend", `${A.R}:${A.blend}`, `${again.R}:${again.blend}`);
  check("formula version constant", FORMULA_VERSION, "maxmean-v1");
}

// -- alpine representative probe: weight table correctness on a synthetic set --
console.log("alpine synthetic structure set (weight-table correctness):");
{
  const alpineCases = [
    { name: "snow-heavy valley", scores: { SNOW_LOAD: 5, LANDSLIDE: 3, WILDFIRE: 2, FLOOD: 2 }, wantR: 4, wantDom: "SNOW_LOAD" },
    { name: "mild valley", scores: { SNOW_LOAD: 2, LANDSLIDE: 1, WILDFIRE: 1, FLOOD: 1 }, wantR: 2, wantDom: "SNOW_LOAD" },
    { name: "all-green", scores: { SNOW_LOAD: 1, LANDSLIDE: 1, WILDFIRE: 1, FLOOD: 1 }, wantR: 1, wantDom: "SNOW_LOAD" }, // tie at 1 → higher weight (0.40)
    { name: "landslide-dominated", scores: { SNOW_LOAD: 2, LANDSLIDE: 5, WILDFIRE: 2, FLOOD: 1 }, wantR: 4, wantDom: "LANDSLIDE" }, // blend 4.16 → 4, guard keeps ≥4
  ];
  for (const c of alpineCases) {
    const r = combine(
      "alpine",
      Object.keys(c.scores).map((d) => dim(d, c.scores[d], false, {}))
    );
    check(`alpine/${c.name}: R`, r.R, c.wantR);
    check(`alpine/${c.name}: dominant`, r.dominant, c.wantDom);
  }
  // applicability sanity: alpine never computes cyclone/heat/drought/surge
  check("alpine applicability set", JSON.stringify(APPLICABILITY.alpine), JSON.stringify(["FLOOD", "WILDFIRE", "SNOW_LOAD", "LANDSLIDE"]));
}

// -- real hazard cache: fixture-backed evaluator tests -------------------------
console.log("hazard cache (fixture-backed) — real-data path, fallback path, provenance:");
{
  const FIXTURE_DIR = join(process.cwd(), "scripts", "fixtures", "hazard-cache");
  const heatFix = createBio5Sampler(FIXTURE_DIR);
  const fireFix = createFwiSampler(FIXTURE_DIR);
  check("fixture bio5 sampler loads", heatFix !== null, true);
  check("fixture fwi sampler loads", fireFix !== null, true);
  const layersFix: StructureLayers = {
    climate: "tropical",
    windCell: () => null,
    srtm: () => null,
    osm: null,
    heat: heatFix,
    fire: fireFix,
  };
  const dimFor = (lat: number, lon: number, d: string): EvaluatedDimension => {
    const e = evaluateStructure(lat, lon, layersFix).find((x) => x.d === d);
    if (!e) throw new Error(`${d} dimension missing`);
    return e;
  };
  // WorldClim BIO5 bands per extreme-heat.md: <32→1, 32–35→2, 35–38→3, 38–41→4, ≥41→5
  const heatCases: [string, number, number][] = [
    ["T=30 → 1", 1.5, -90],
    ["T=29 → 1", -1.5, -90],
    ["T=33 → 2", 1.5, -89],
    ["T=34 → 2", -2, -89],
    ["T=36 → 3", 1.5, -88],
    ["T=39 → 4", 1.5, -87],
    ["T=42 → 5", 1.5, -86],
  ];
  for (const [name, lat, lon] of heatCases) check(`heat ${name}`, dimFor(lat, lon, "EXTREME_HEAT").score, Number(name.split("→ ")[1]));
  // longitude wrap: 271°E ≡ −89° → T=33 → 2
  check("heat longitude wrap 271°E ≡ −89°", dimFor(1.5, 271, "EXTREME_HEAT").score, 2);
  // ocean cell with a valid cell within 0.5° → spec fallback 1 (nearest valid cell)
  const heatNear = dimFor(0, -87, "EXTREME_HEAT");
  check("heat ocean cell → nearest valid within 0.5° (T=41 → 5, spec: T ≥ 41)", heatNear.score, 5);
  check("heat real-path provenance", dimFor(1.5, -90, "EXTREME_HEAT").dataset?.startsWith("WorldClim v2.1 BIO5"), true);
  check("heat real-path flags low_confidence=false", dimFor(1.5, -90, "EXTREME_HEAT").low_confidence, false);
  check("heat real-path coverage_ok=true", dimFor(1.5, -90, "EXTREME_HEAT").coverage_ok, true);
  // isolated ocean band (no valid cell within 0.5°) → honest fallback 3 (score 1, low_confidence)
  const heatNone = dimFor(-0.5, -90, "EXTREME_HEAT");
  check("heat no-cell fallback score", heatNone.score, 1);
  check("heat no-cell fallback label unchanged", heatNone.dataset, "not ingested — WorldClim v2.1 BIO5 (worldclim.org) unreachable from deployment env");
  check("heat no-cell fallback low_confidence", heatNone.low_confidence, true);
  // GFWED FWI bands per wildfire.md/NRCan: <5.2→1, 5.2–11.2→2, 11.2–21.3→3, 21.3–38→4, ≥38→5
  const fireCases: [string, number, number][] = [
    ["FWI=3 → 1", 1.5, -90],
    ["FWI=8 → 2", 1.5, -89],
    ["FWI=15 → 3", 1.5, -88],
    ["FWI=25 → 4", 0.5, -88],
    ["FWI=45 → 5", 1.5, -87],
    ["FWI=0.5 → 1", 1.5, -86],
    ["FWI=11.5 → 3", 0.5, -85],
  ];
  for (const [name, lat, lon] of fireCases) check(`fire ${name}`, dimFor(lat, lon, "WILDFIRE").score, Number(name.split("→ ")[1]));
  const fireReal = dimFor(1.5, -90, "WILDFIRE");
  check("fire real-path provenance", fireReal.dataset?.startsWith("NASA GISS GFWED v2 (MERRA-2)"), true);
  check("fire real-path flagged low_confidence (monthly-mean ≠ daily p90)", fireReal.low_confidence, true);
  check("fire real-path coverage_ok", fireReal.coverage_ok, true);
  const fireNone = dimFor(-0.5, -90, "WILDFIRE");
  check("fire no-cell fallback score", fireNone.score, 1);
  check("fire no-cell fallback label unchanged", fireNone.dataset, "not ingested — NASA GISS GFWED FWI climatology / GFED4s");
  // fallback path activates when the cache is absent (empty dir ⇒ sampler null)
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinOs } = await import("node:path");
  const emptyDir = mkdtempSync(joinOs(tmpdir(), "hazard-cache-empty-"));
  check("sampler returns null on empty cache dir", createBio5Sampler(emptyDir) === null, true);
  check("fwi sampler returns null on empty cache dir", createFwiSampler(emptyDir) === null, true);
  const layersNone: StructureLayers = { climate: "tropical", windCell: () => null, srtm: () => null, osm: null, heat: null, fire: null };
  const dimsNone = evaluateStructure(25.77, -80.19, layersNone);
  check("fallback heat label (cache absent)", dimsNone.find((x) => x.d === "EXTREME_HEAT")!.dataset, "not ingested — WorldClim v2.1 BIO5 (worldclim.org) unreachable from deployment env");
  check("fallback fire label (cache absent)", dimsNone.find((x) => x.d === "WILDFIRE")!.dataset, "not ingested — NASA GISS GFWED FWI climatology / GFED4s");
  // provenance shape stored per score row (same construction as runAnalysisForArea)
  const dimsFix = evaluateStructure(1.5, -90, layersFix);
  const sourcesHazards: Record<string, unknown> = {};
  for (const e of dimsFix) {
    sourcesHazards[e.d] = { dataset: e.dataset, status: e.missing ? "not_assessed" : "scored" };
  }
  const sources = { climate_type: "tropical", hazards: sourcesHazards };
  check("sources JSON records real heat source", JSON.stringify(sources).includes("WorldClim v2.1 BIO5"), true);
  check("sources JSON records real fire source", JSON.stringify(sources).includes("NASA GISS GFWED"), true);
  // combination with real-data dims stays 1..5 and honest status
  const combined = combine("tropical", dimsFix);
  check("combine with real dims: R in 1..5", Number.isInteger(combined.R) && combined.R >= 1 && combined.R <= 5, true);
  check("combine with real dims: status scored", combined.status, "scored");
  check("combine with real dims: dominant set", typeof combined.dominant, "string");
}

// -- drought / landslide / snow-load: fixture-backed evaluator tests ----------
console.log("hazard cache (fixture-backed) — drought, landslide, snow-load:");
{
  const FIXTURE_DIR = join(process.cwd(), "scripts", "fixtures", "hazard-cache");
  const droughtFix = createDroughtSampler(FIXTURE_DIR);
  const snowFix = createSnowSampler(FIXTURE_DIR);
  const landFix = createLandslideSampler(FIXTURE_DIR);
  check("fixture drought sampler loads", droughtFix !== null, true);
  check("fixture snow sampler loads", snowFix !== null, true);
  check("fixture landslide sampler loads", landFix !== null, true);
  const baseLayers = {
    windCell: () => null,
    srtm: () => null,
    osm: null,
    heat: null,
    fire: null,
    drought: droughtFix,
    snow: snowFix,
    landslide: landFix,
  };
  const dimIn = (climate: string, lat: number, lon: number, d: string): EvaluatedDimension => {
    const e = evaluateStructure(lat, lon, { climate, ...baseLayers } as StructureLayers).find((x) => x.d === d);
    if (!e) throw new Error(`${d} dimension missing for climate ${climate}`);
    return e;
  };

  // DROUGHT — drought.md fallback 1 (U.S. Drought Monitor), same F bands:
  // <0.10→1, 0.10–0.20→2, 0.20–0.30→3, 0.30–0.40→4, ≥0.40→5
  const droughtCases: [string, number, number, number][] = [
    ["F=0.02 → 1", 1.5, -90, 1],
    ["F=0.12 → 2", 1.5, -89.5, 2],
    ["F=0.22 → 3", 1.5, -89, 3],
    ["F=0.32 → 4", 1.5, -88.5, 4],
    ["F=0.45 → 5", 1.5, -88, 5],
    ["F=0.10 → 2 (boundary)", 1.0, -90, 2],
    ["F=0.20 → 3 (boundary)", 1.0, -89.5, 3],
    ["F=0.30 → 4 (boundary)", 1.0, -89, 4],
    ["F=0.40 → 5 (boundary)", 1.0, -88.5, 5],
    ["F=0.099 → 1", 1.0, -87.5, 1],
    ["F=0.199 → 2", 1.0, -87, 2],
    ["F=0.299 → 3", 1.0, -86.5, 3],
    ["F=0.399 → 4", 1.0, -86, 4],
  ];
  for (const [name, lat, lon, want] of droughtCases) {
    check(`drought ${name}`, dimIn("arid", lat, lon, "DROUGHT").score, want);
  }
  const droughtReal = dimIn("arid", 1.5, -90, "DROUGHT");
  check("drought real-path provenance", droughtReal.dataset?.startsWith("U.S. Drought Monitor county percent-area D2–D4"), true);
  check("drought real-path flagged low_confidence (USDM substitution for SPEI-GDM)", droughtReal.low_confidence, true);
  check("drought real-path coverage_ok", droughtReal.coverage_ok, true);
  check("drought real-path raw = F", droughtReal.raw, 0.02, 1e-5);
  check("drought real-path attribution", droughtReal.attribution?.includes("University of Nebraska-Lincoln"), true);
  // NaN cell (outside the U.S.) → unchanged "not assessed" fallback
  const droughtNone = dimIn("arid", 1.5, -87.5, "DROUGHT");
  check("drought no-cell fallback score", droughtNone.score, null);
  check("drought no-cell fallback missing", droughtNone.missing, true);
  check("drought no-cell fallback label unchanged", droughtNone.dataset, "not ingested — SPEI Global Drought Monitor (spei.csic.es) unreachable");

  // SNOW_LOAD — snow-load.md fallback 1 (NCEI normals), bands:
  // <5→1, 5–25→2, 25–50→3, ≥50→4; always low_confidence
  const snowCases: [string, number, number, number][] = [
    ["D=0 → 1", 1.5, -90, 1],
    ["D=5.08 → 2", 1.5, -89.5, 2],
    ["D=25.4 → 3", 1.5, -89, 3],
    ["D=50.8 → 4", 1.5, -88.5, 4],
    ["D=4.9 → 1", 1.5, -87.5, 1],
    ["D=24.9 → 2", 1.5, -87, 2],
    ["D=49.9 → 3", 1.5, -86.5, 3],
    ["D=5 → 2 (boundary)", 1.0, -90, 2],
    ["D=25 → 3 (boundary)", 1.0, -89.5, 3],
    ["D=50 → 4 (boundary)", 1.0, -89, 4],
  ];
  for (const [name, lat, lon, want] of snowCases) {
    check(`snow ${name}`, dimIn("continental", lat, lon, "SNOW_LOAD").score, want);
  }
  const snowReal = dimIn("continental", 1.5, -89, "SNOW_LOAD");
  check("snow real-path provenance", snowReal.dataset?.startsWith("NOAA/NCEI U.S. Climate Normals 1991–2020"), true);
  check("snow real-path flagged low_confidence", snowReal.low_confidence, true);
  check("snow real-path coverage_ok", snowReal.coverage_ok, true);
  check("snow real-path raw = depth cm", snowReal.raw, 25.4, 1e-5);
  // NaN cell (no station within 0.5°) → fallback 2 (score 1, no coverage)
  const snowNone = dimIn("continental", 1.5, -88, "SNOW_LOAD");
  check("snow no-cell fallback score", snowNone.score, 1);
  check("snow no-cell fallback label unchanged", snowNone.dataset, "not ingested — ERA5 monthly snow depth (CDS, credential-gated)");
  check("snow no-cell fallback coverage_ok", snowNone.coverage_ok, false);
  check("snow no-cell fallback low_confidence", snowNone.low_confidence, true);

  // LANDSLIDE — ThinkHazard (GFDRR) landslide hazard level, the substitute
  // source because the NASA GLC export and SEDAC are unreachable. ThinkHazard's
  // 4-level scale maps to the spec bands: Very low→1, Low→2, Medium→3, High→4
  // (no band 5: the qualitative scale has no "very high" class); always
  // low_confidence; provenance names the substitution.
  const landCases: [string, number, number, number][] = [
    ["level 1 (VLO) → 1", 1.5, -90, 1],
    ["level 2 (LOW) → 2", 1.5, -89.5, 2],
    ["level 3 (MED) → 3", 1.5, -89, 3],
    ["level 4 (HIG) → 4", 1.5, -88.5, 4],
    ["level 1 (VLO) → 1 (row 1)", 1.0, -90, 1],
    ["level 3 (MED) → 3 (row 1)", 1.0, -88, 3],
    ["level 4 (HIG) → 4 (row 1)", 1.0, -86.5, 4],
  ];
  for (const [name, lat, lon, want] of landCases) {
    check(`landslide ${name}`, dimIn("alpine", lat, lon, "LANDSLIDE").score, want);
  }
  const landReal = dimIn("alpine", 1.5, -89, "LANDSLIDE");
  check("landslide real-path provenance", landReal.dataset?.startsWith("ThinkHazard! (GFDRR) landslide hazard level"), true);
  check("landslide provenance flags the substitution (GLC unreachable)", landReal.note?.includes("GLC unreachable") && landReal.note?.includes("ThinkHazard (GFDRR) level used"), true);
  check("landslide provenance names the substitute source", landReal.dataset?.includes("substitute"), true);
  check("landslide real-path flagged low_confidence", landReal.low_confidence, true);
  check("landslide real-path coverage_ok", landReal.coverage_ok, true);
  check("landslide real-path raw = ThinkHazard level", landReal.raw, 3);
  check("landslide attribution credits ThinkHazard (GFDRR)", landReal.attribution?.includes("ThinkHazard"), true);
  check("landslide high level (HIG) raw = 4", dimIn("alpine", 1.5, -88.5, "LANDSLIDE").raw, 4);
  // NaN cell (outside the U.S. / no ThinkHazard level) → unchanged "not assessed" fallback
  const landNone = dimIn("alpine", 1.5, -88, "LANDSLIDE");
  check("landslide no-cell fallback score", landNone.score, null);
  check("landslide no-cell fallback missing", landNone.missing, true);
  check("landslide no-cell fallback label unchanged", landNone.dataset, "not ingested — Global Landslide Hazard Distribution (SEDAC, DOI 10.7927/H4P848VZ)");
  check("landslide no-cell fallback coverage_ok", landNone.coverage_ok, false);
  check("landslide no-cell fallback low_confidence", landNone.low_confidence, true);
  const landOut = dimIn("alpine", 0.0, -90, "LANDSLIDE"); // row 2+ is NaN (outside coverage)
  check("landslide outside coverage → not assessed", landOut.missing, true);

  // fallback path when the cache is absent (empty dir ⇒ samplers null)
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join: joinOs } = await import("node:path");
  const emptyDir2 = mkdtempSync(joinOs(tmpdir(), "hazard-cache-empty2-"));
  check("drought sampler returns null on empty cache dir", createDroughtSampler(emptyDir2) === null, true);
  check("snow sampler returns null on empty cache dir", createSnowSampler(emptyDir2) === null, true);
  check("landslide sampler returns null on empty cache dir", createLandslideSampler(emptyDir2) === null, true);
  const layersNone2: StructureLayers = {
    climate: "alpine",
    windCell: () => null,
    srtm: () => null,
    osm: null,
    heat: null,
    fire: null,
    drought: null,
    snow: null,
    landslide: null,
  };
  const alpineNone = evaluateStructure(1.5, -90, layersNone2);
  check("fallback drought missing (cache absent)", alpineNone.find((x) => x.d === "DROUGHT")?.missing, undefined); // arid only — not applicable to alpine
  check("fallback snow label (cache absent)", alpineNone.find((x) => x.d === "SNOW_LOAD")!.dataset, "not ingested — ERA5 monthly snow depth (CDS, credential-gated)");
  check("fallback landslide missing (cache absent)", alpineNone.find((x) => x.d === "LANDSLIDE")!.missing, true);
  check("fallback landslide label (cache absent)", alpineNone.find((x) => x.d === "LANDSLIDE")!.dataset, "not ingested — Global Landslide Hazard Distribution (SEDAC, DOI 10.7927/H4P848VZ)");
  const aridNone = evaluateStructure(1.5, -90, { ...layersNone2, climate: "arid" });
  check("fallback drought missing (cache absent, arid)", aridNone.find((x) => x.d === "DROUGHT")!.missing, true);
  check("fallback drought label (cache absent)", aridNone.find((x) => x.d === "DROUGHT")!.dataset, "not ingested — SPEI Global Drought Monitor (spei.csic.es) unreachable");

  // Miami tropical demo must be unaffected: the three hazards are not in the
  // tropical applicability set, so real samplers change nothing for tropical.
  const tropWithout = evaluateStructure(25.77, -80.19, { climate: "tropical", windCell: () => null, srtm: () => null, osm: null, heat: null, fire: null });
  const tropWith = evaluateStructure(25.77, -80.19, { climate: "tropical", ...baseLayers } as StructureLayers);
  check(
    "tropical dims exclude DROUGHT/SNOW_LOAD/LANDSLIDE",
    tropWith.some((x) => x.d === "DROUGHT" || x.d === "SNOW_LOAD" || x.d === "LANDSLIDE"),
    false
  );
  check(
    "tropical dims identical with vs without the new samplers",
    JSON.stringify(tropWith),
    JSON.stringify(tropWithout)
  );
  check(
    "tropical combined R identical with vs without the new samplers",
    `${combine("tropical", tropWith).R}:${combine("tropical", tropWith).blend}`,
    `${combine("tropical", tropWithout).R}:${combine("tropical", tropWithout).blend}`
  );

  // provenance shape + combination with the new real dims stays 1..5 and honest
  const aridDims = evaluateStructure(1.5, -90, { climate: "arid", ...baseLayers } as StructureLayers);
  const aridSources: Record<string, unknown> = {};
  for (const e of aridDims) aridSources[e.d] = { dataset: e.dataset, status: e.missing ? "not_assessed" : "scored" };
  check("sources JSON records real drought source", JSON.stringify(aridSources).includes("U.S. Drought Monitor"), true);
  const alpineDims = evaluateStructure(1.5, -90, { climate: "alpine", ...baseLayers } as StructureLayers);
  check("sources JSON records real snow source", JSON.stringify(alpineDims).includes("NOAA/NCEI U.S. Climate Normals"), true);
  check("sources JSON records real landslide source (ThinkHazard substitute)", JSON.stringify(alpineDims).includes("ThinkHazard! (GFDRR)"), true);
  for (const [climate, dims] of [["arid", aridDims], ["alpine", alpineDims]] as const) {
    const c = combine(climate, dims);
    check(`combine (${climate}) with new real dims: R in 1..5`, Number.isInteger(c.R) && c.R >= 1 && c.R <= 5, true);
    check(`combine (${climate}) with new real dims: status scored`, c.status, "scored");
  }
}

// -- demo area run ------------------------------------------------------------
async function demo(): Promise<void> {
  console.log("demo: staging layers…");
  cacheSrtmTile(25.7743, -80.1937, "/tmp/layers/N25W081.hgt.gz");
  const tracks = ensureIbtracsTracks();
  console.log(`demo: IBTrACS tracks ingested: ${tracks.count} (ok=${tracks.ok}${tracks.note ? " note=" + tracks.note : ""})`);
  const area = db.query<AnalysisRow, [number, number]>(
    "SELECT * FROM areas WHERE id = ? AND is_demo = 1"
  ).get(1) as unknown as import("~/lib/db").AreaRow;
  if (!area) throw new Error("demo area missing");
  console.log(`demo: scoring area #${area.id} "${area.name}" (${area.climate_type}, ${(db.query<{n:number},[number]>("SELECT COUNT(*) n FROM structures WHERE area_id=?").get(1)!).n} structures)`);
  const { analysisId, summary, errors } = await runAnalysisForArea(area, null);
  console.log(`demo: analysis #${analysisId}`);
  console.log(`demo: ERRORS: ${errors.length ? JSON.stringify(errors) : "none"}`);
  console.log(`demo: area_average=${summary.area_average} pct_high_vhigh=${summary.pct_high_vhigh} dominant=${summary.dominant_hazard_area}`);
  console.log(`demo: distribution=${JSON.stringify(summary.distribution)}`);
  console.log(`demo: blend ${summary.blend.min}…${summary.blend.max} (mean ${summary.blend.mean})`);
  console.log(`demo: statuses=${JSON.stringify(summary.statuses)}`);
  const rows = db
    .query<{ n: number; overall_score: number }, [number]>(
      "SELECT COUNT(*) n, overall_score FROM structure_scores WHERE analysis_id = ? GROUP BY overall_score ORDER BY overall_score"
    )
    .all(analysisId);
  console.log(`demo: score rows → ${rows.map((r) => `${r.overall_score}×${r.n}`).join(", ")}`);
  if (summary.area_average < 3.5 || summary.area_average > 4.5) {
    failures++;
    console.error("  FAIL demo area_average outside 3.5–4.5 band");
  } else {
    console.log("  ok   demo area_average within 3.5–4.5 band");
  }
}

const runDemo = process.argv.includes("--demo");
if (runDemo) {
  await demo();
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) FAILED`);
  process.exit(1);
}
console.log("\nAll scoring tests passed.");