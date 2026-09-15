/* Fahrenheit Tire — TireSpec.
   The authored bridge between three photos of a real tire and the procedural
   model in tire-model.js.

   Nothing in here is inferred automatically. A person reads the numbers off the
   photos and writes them down. From that point on the bake is deterministic:
   the same spec produces the same GLB and the same stills, on the same locked
   camera and lighting rig, for every tire in the catalogue.

   Units: metres everywhere the model uses metres (rows, gap, dims), millimetres
   and inches only inside `size`, where the trade already speaks them. */

export type TreadBasePattern = "winter" | "touring" | "allterrain";

export const TREAD_BASE_PATTERNS: readonly TreadBasePattern[] = [
  "winter",
  "touring",
  "allterrain",
] as const;

/** Row measurements are authored either in metres from the tread centreline,
 *  or as a fraction of the tread half-width so one programme carries across
 *  every size without re-measuring. */
export type RowUnits = "m" | "fraction";

export interface TireSize {
  /** Section width, millimetres. 225 in `225/65R17`. */
  width: number;
  /** Aspect ratio, percent of section width. 65 in `225/65R17`. */
  aspect: number;
  /** Rim diameter, inches. 17 in `225/65R17`. */
  rim: number;
  /** Load index, as printed. Kept a string — it is a code, not a quantity. */
  loadIndex: string;
  /** Speed rating letter, as printed. */
  speedRating: string;
}

export interface TreadRow {
  /** Row centre, from the tread centreline. */
  yc: number;
  /** Row width. */
  w: number;
  /** Lateral sub-blocks across the row. */
  lat: number;
  /** Slabs per block — one sipe cut between each adjacent pair. */
  sipes: number;
  /** Block rotation, degrees. Directional treads run ± across the centreline. */
  skew: number;
  /** Circumferential offset, as a fraction of one pitch. */
  stagger: number;
}

export interface TreadSpec {
  basePattern: TreadBasePattern;
  /** Blocks around the circumference. Fewer, larger pitches read as aggressive. */
  pitches: number;
  rows: TreadRow[];
  /** Circumferential void between blocks, metres. */
  gap: number;
  /** How `yc` and `w` in `rows` are expressed. Defaults to metres. */
  rowUnits?: RowUnits;
}

export interface SidewallSpec {
  /** Always `FAHRENHEIT` — no real manufacturer names or logos, ever. */
  brandText: string;
  /** Programme code moulded under the size, e.g. `TORCH W-1`. */
  programmeCode: string;
  /** Further moulded marks, e.g. `M+S`, `TUBELESS`, `3PMSF`. */
  extraMarks: string[];
}

export interface TireMaps {
  /** Path under `public/`, e.g. `tire-photos/winter-torch-w1/tread.jpg`. */
  treadPhoto?: string;
  sidewallPhoto?: string;
}

export interface StillSpec {
  /** Output filename stem. `hero` becomes `hero.png`. */
  name: string;
  /** Degrees around the wheel axis. */
  azimuth: number;
  /** Degrees above the tire's centre. */
  elevation: number;
  /** Metres from the tire's geometric centre. */
  distance: number;
  fov: number;
}

export interface OutputSpec {
  stills: StillSpec[];
  glb: boolean;
}

export interface TireSpec {
  /** Lowercase kebab. Becomes the output directory name, so it is path-safe. */
  sku: string;
  displayName: string;
  size: TireSize;
  tread: TreadSpec;
  sidewall: SidewallSpec;
  maps?: TireMaps;
  output: OutputSpec;
}

/* ------------------------------------------------------------------ *
 * Locked output defaults
 * ------------------------------------------------------------------ */

/** The locked hero framing. Every asset in the kit is shot from here, so the
 *  catalogue reads as one set. Values come from designPrototype/README.md. */
export const HERO_STILL: StillSpec = {
  name: "hero",
  azimuth: -45,
  elevation: 12,
  distance: 1.3,
  fov: 34,
};

export const DEFAULT_OUTPUT: OutputSpec = {
  stills: [HERO_STILL],
  glb: true,
};

export const DEFAULT_EXTRA_MARKS: readonly string[] = ["M+S", "TUBELESS"] as const;

export const BRAND_TEXT = "FAHRENHEIT";

/** Long edge of a baked still, in device pixels. */
export const STILL_LONG_EDGE = 2048;

/** Stills render at this pixel ratio; the CSS size is the long edge over it. */
export const STILL_PIXEL_RATIO = 2;

/* ------------------------------------------------------------------ *
 * Geometry
 * ------------------------------------------------------------------ */

export interface TireDims {
  /** Bead-seat radius. */
  rimR: number;
  /** Overall radius at the tread crown, centreline. */
  odR: number;
  treadDepth: number;
  /** Half of the moulded tread width. */
  treadHalf: number;
  /** Half section width. */
  halfW: number;
  /** Axial position of the bead. */
  beadY: number;
}

/** The constants hard-coded in tire-model.js for the reference 225/65R17.
 *  Mirrored here so a derived size can be compared against them: a spec that
 *  lands on these values is built with the model's own untouched defaults. */
export const REFERENCE_DIMS: TireDims = {
  rimR: 0.2159,
  odR: 0.362,
  treadDepth: 0.011,
  treadHalf: 0.0915,
  halfW: 0.1125,
  beadY: 0.0955,
};

export const REFERENCE_SIZE: TireSize = {
  width: 225,
  aspect: 65,
  rim: 17,
  loadIndex: "102",
  speedRating: "H",
};

const MM_PER_INCH = 25.4;

/* Shoulder and bead sit at fixed proportions of the section width on every
   size in the range, so they follow the half-width rather than being re-measured. */
const TREAD_HALF_RATIO = REFERENCE_DIMS.treadHalf / REFERENCE_DIMS.halfW;
const BEAD_Y_RATIO = REFERENCE_DIMS.beadY / REFERENCE_DIMS.halfW;

/** Millimetre-level rounding. Keeps derived dims stable in a manifest across
 *  machines rather than carrying float noise into the spec hash. */
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function deriveDims(size: TireSize): TireDims {
  const halfW = r6(size.width / 2000);
  const rimR = r6((size.rim * MM_PER_INCH) / 2000);
  const sectionHeight = (size.width * (size.aspect / 100)) / 1000;
  return {
    rimR,
    odR: r6(rimR + sectionHeight),
    // Moulded depth is ~11 mm across the whole passenger range; it does not
    // scale with section width the way the carcass does.
    treadDepth: REFERENCE_DIMS.treadDepth,
    treadHalf: r6(halfW * TREAD_HALF_RATIO),
    halfW,
    beadY: r6(halfW * BEAD_Y_RATIO),
  };
}

/** Half a millimetre — below the tread-block bevel, so indistinguishable. */
const DIMS_EPSILON = 0.0005;

export function dimsAreReference(dims: TireDims): boolean {
  return (Object.keys(REFERENCE_DIMS) as (keyof TireDims)[]).every(
    (k) => Math.abs(dims[k] - REFERENCE_DIMS[k]) <= DIMS_EPSILON,
  );
}

/** The dims to hand `buildTire`, or `null` when the model's own constants
 *  already describe this size. A 225/65R17 therefore renders byte-identical
 *  to the prototype hero rather than to a re-derived approximation of it. */
export function dimsOverrideFor(size: TireSize): TireDims | null {
  const dims = deriveDims(size);
  return dimsAreReference(dims) ? null : dims;
}

/** Rows as tire-model.js wants them: metres from the tread centreline. */
export function resolveTreadRows(tread: TreadSpec, dims: TireDims): TreadRow[] {
  if ((tread.rowUnits ?? "m") === "m") return tread.rows.map((r) => ({ ...r }));
  return tread.rows.map((r) => ({
    ...r,
    yc: r6(r.yc * dims.treadHalf),
    w: r6(r.w * dims.treadHalf),
  }));
}

/* ------------------------------------------------------------------ *
 * Formatting
 * ------------------------------------------------------------------ */

/** `225/65R17` — always rendered in JetBrains Mono, never in Barlow. */
export function sizeCode(size: TireSize): string {
  return `${size.width}/${size.aspect}R${size.rim}`;
}

/** `102H` */
export function loadSpeedCode(size: TireSize): string {
  return `${size.loadIndex}${size.speedRating}`;
}

/** `225-65R17` — the same code where a `/` cannot go. */
export function sizeSlug(size: TireSize): string {
  return `${size.width}-${size.aspect}R${size.rim}`;
}

/** The second sidewall line, exactly as it is moulded. */
export function sidewallMarkLine(spec: TireSpec): string {
  return [spec.sidewall.programmeCode, ...spec.sidewall.extraMarks].join("   ");
}

/** Normalise a `maps` path to a site-absolute URL under public/. */
export function photoUrl(path: string): string {
  return path.startsWith("/") ? path : `/${path.replace(/^\.?\//, "")}`;
}

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

export class TireSpecError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Invalid tire spec:\n  - ${issues.join("\n  - ")}`);
    this.name = "TireSpecError";
    this.issues = issues;
  }
}

const SKU_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const STILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/* Photo paths land in a URL and in a file path, so no traversal, no absolutes. */
const PHOTO_RE = /^[A-Za-z0-9._\-/]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

type Ctx = { issues: string[] };

function num(ctx: Ctx, v: unknown, at: string, min?: number, max?: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    ctx.issues.push(`${at}: expected a finite number, got ${JSON.stringify(v)}`);
    return 0;
  }
  if (min !== undefined && v < min) ctx.issues.push(`${at}: ${v} is below the minimum ${min}`);
  if (max !== undefined && v > max) ctx.issues.push(`${at}: ${v} is above the maximum ${max}`);
  return v;
}

function int(ctx: Ctx, v: unknown, at: string, min: number, max: number): number {
  const n = num(ctx, v, at, min, max);
  if (!Number.isInteger(n)) ctx.issues.push(`${at}: expected a whole number, got ${n}`);
  return Math.round(n);
}

function str(ctx: Ctx, v: unknown, at: string, re?: RegExp): string {
  if (typeof v !== "string" || v.length === 0) {
    ctx.issues.push(`${at}: expected a non-empty string, got ${JSON.stringify(v)}`);
    return "";
  }
  if (re && !re.test(v)) ctx.issues.push(`${at}: ${JSON.stringify(v)} does not match ${re}`);
  return v;
}

function parseSize(ctx: Ctx, v: unknown): TireSize {
  if (!isRecord(v)) {
    ctx.issues.push("size: expected an object");
    return { ...REFERENCE_SIZE };
  }
  return {
    width: int(ctx, v.width, "size.width", 105, 405),
    aspect: int(ctx, v.aspect, "size.aspect", 20, 95),
    rim: num(ctx, v.rim, "size.rim", 10, 26),
    loadIndex: str(ctx, v.loadIndex, "size.loadIndex", /^\d{2,3}$/),
    speedRating: str(ctx, v.speedRating, "size.speedRating", /^[A-Z]{1,2}$/),
  };
}

function parseRow(ctx: Ctx, v: unknown, at: string): TreadRow {
  if (!isRecord(v)) {
    ctx.issues.push(`${at}: expected an object`);
    return { yc: 0, w: 0.03, lat: 1, sipes: 1, skew: 0, stagger: 0 };
  }
  return {
    yc: num(ctx, v.yc, `${at}.yc`, -0.2, 0.2),
    w: num(ctx, v.w, `${at}.w`, 0.002, 0.2),
    lat: int(ctx, v.lat, `${at}.lat`, 1, 6),
    sipes: int(ctx, v.sipes, `${at}.sipes`, 1, 8),
    skew: num(ctx, v.skew, `${at}.skew`, -45, 45),
    stagger: num(ctx, v.stagger, `${at}.stagger`, -1, 1),
  };
}

function parseTread(ctx: Ctx, v: unknown): TreadSpec {
  if (!isRecord(v)) {
    ctx.issues.push("tread: expected an object");
    return { basePattern: "winter", pitches: 40, rows: [], gap: 0.0135 };
  }
  const basePattern = str(ctx, v.basePattern, "tread.basePattern") as TreadBasePattern;
  if (basePattern && !TREAD_BASE_PATTERNS.includes(basePattern)) {
    ctx.issues.push(
      `tread.basePattern: expected one of ${TREAD_BASE_PATTERNS.join(" | ")}, got ${JSON.stringify(basePattern)}`,
    );
  }
  const rowUnits = v.rowUnits === undefined ? "m" : (v.rowUnits as RowUnits);
  if (rowUnits !== "m" && rowUnits !== "fraction") {
    ctx.issues.push(`tread.rowUnits: expected "m" or "fraction", got ${JSON.stringify(v.rowUnits)}`);
  }
  let rows: TreadRow[] = [];
  if (!Array.isArray(v.rows) || v.rows.length === 0) {
    ctx.issues.push("tread.rows: expected a non-empty array");
  } else if (v.rows.length > 9) {
    ctx.issues.push(`tread.rows: ${v.rows.length} rows is more than the 9 the moulding allows`);
  } else {
    rows = v.rows.map((r, i) => parseRow(ctx, r, `tread.rows[${i}]`));
  }
  return {
    basePattern,
    pitches: int(ctx, v.pitches, "tread.pitches", 8, 96),
    rows,
    gap: num(ctx, v.gap, "tread.gap", 0.0005, 0.08),
    rowUnits,
  };
}

function parseSidewall(ctx: Ctx, v: unknown): SidewallSpec {
  if (!isRecord(v)) {
    ctx.issues.push("sidewall: expected an object");
    return { brandText: BRAND_TEXT, programmeCode: "", extraMarks: [...DEFAULT_EXTRA_MARKS] };
  }
  let extraMarks: string[] = [...DEFAULT_EXTRA_MARKS];
  if (v.extraMarks !== undefined) {
    if (!Array.isArray(v.extraMarks)) {
      ctx.issues.push("sidewall.extraMarks: expected an array of strings");
    } else {
      extraMarks = v.extraMarks.map((m, i) => str(ctx, m, `sidewall.extraMarks[${i}]`));
    }
  }
  const brandText = v.brandText === undefined ? BRAND_TEXT : str(ctx, v.brandText, "sidewall.brandText");
  return {
    brandText,
    programmeCode: str(ctx, v.programmeCode, "sidewall.programmeCode"),
    extraMarks,
  };
}

function parseMaps(ctx: Ctx, v: unknown): TireMaps | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isRecord(v)) {
    ctx.issues.push("maps: expected an object");
    return undefined;
  }
  const out: TireMaps = {};
  for (const key of ["treadPhoto", "sidewallPhoto"] as const) {
    const raw = v[key];
    if (raw === undefined || raw === null) continue;
    const path = str(ctx, raw, `maps.${key}`, PHOTO_RE);
    if (path.includes("..")) ctx.issues.push(`maps.${key}: must not contain ".."`);
    else if (path) out[key] = path;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseStill(ctx: Ctx, v: unknown, at: string): StillSpec {
  if (!isRecord(v)) {
    ctx.issues.push(`${at}: expected an object`);
    return { ...HERO_STILL };
  }
  return {
    name: str(ctx, v.name, `${at}.name`, STILL_NAME_RE),
    azimuth: num(ctx, v.azimuth, `${at}.azimuth`, -360, 360),
    elevation: num(ctx, v.elevation, `${at}.elevation`, -89, 89),
    distance: num(ctx, v.distance, `${at}.distance`, 0.4, 10),
    fov: num(ctx, v.fov, `${at}.fov`, 8, 90),
  };
}

function parseOutput(ctx: Ctx, v: unknown): OutputSpec {
  if (v === undefined || v === null) return { stills: [{ ...HERO_STILL }], glb: true };
  if (!isRecord(v)) {
    ctx.issues.push("output: expected an object");
    return { stills: [{ ...HERO_STILL }], glb: true };
  }
  let stills: StillSpec[];
  if (v.stills === undefined) {
    stills = [{ ...HERO_STILL }];
  } else if (!Array.isArray(v.stills)) {
    ctx.issues.push("output.stills: expected an array");
    stills = [{ ...HERO_STILL }];
  } else {
    stills = v.stills.map((s, i) => parseStill(ctx, s, `output.stills[${i}]`));
  }
  // The hero angle is the one frame every downstream asset relies on; it is
  // added back rather than reported, so no spec can accidentally drop it.
  if (!stills.some((s) => s.name === HERO_STILL.name)) stills = [{ ...HERO_STILL }, ...stills];
  const seen = new Set<string>();
  for (const s of stills) {
    if (seen.has(s.name)) ctx.issues.push(`output.stills: duplicate still name ${JSON.stringify(s.name)}`);
    seen.add(s.name);
  }
  const glb = v.glb === undefined ? true : v.glb;
  if (typeof glb !== "boolean") ctx.issues.push(`output.glb: expected a boolean, got ${JSON.stringify(glb)}`);
  return { stills, glb: glb === true };
}

/** Structural validation. Throws `TireSpecError` listing every problem at once
 *  — a spec is authored by hand, so one error per run would be cruel. */
export function parseTireSpec(input: unknown): TireSpec {
  const ctx: Ctx = { issues: [] };
  if (!isRecord(input)) throw new TireSpecError(["expected a JSON object at the top level"]);

  const spec: TireSpec = {
    sku: str(ctx, input.sku, "sku", SKU_RE),
    displayName: str(ctx, input.displayName, "displayName"),
    size: parseSize(ctx, input.size),
    tread: parseTread(ctx, input.tread),
    sidewall: parseSidewall(ctx, input.sidewall),
    maps: parseMaps(ctx, input.maps),
    output: parseOutput(ctx, input.output),
  };

  if (ctx.issues.length > 0) throw new TireSpecError(ctx.issues);
  return spec;
}

export type SpecParseResult =
  | { ok: true; spec: TireSpec }
  | { ok: false; issues: string[] };

export function safeParseTireSpec(input: unknown): SpecParseResult {
  try {
    return { ok: true, spec: parseTireSpec(input) };
  } catch (err) {
    if (err instanceof TireSpecError) return { ok: false, issues: err.issues };
    return { ok: false, issues: [err instanceof Error ? err.message : String(err)] };
  }
}

/* ------------------------------------------------------------------ *
 * Lint — plausibility, not correctness. Surfaced in the harness and
 * recorded in the manifest; never fatal, because a judgement call on a
 * shoulder lug is the author's to make.
 * ------------------------------------------------------------------ */

export function lintTireSpec(spec: TireSpec): string[] {
  const warnings: string[] = [];
  const dims = deriveDims(spec.size);
  const rows = resolveTreadRows(spec.tread, dims);

  for (const [i, row] of rows.entries()) {
    const edge = Math.abs(row.yc) + row.w / 2;
    if (edge > dims.treadHalf * 1.02) {
      warnings.push(
        `tread.rows[${i}] reaches ${(edge * 1000).toFixed(1)} mm from the centreline, past the ` +
          `${(dims.treadHalf * 1000).toFixed(1)} mm tread half-width — the block will hang over the shoulder.`,
      );
    }
  }

  const sorted = [...rows].sort((a, b) => a.yc - b.yc);
  for (let i = 1; i < sorted.length; i++) {
    const gapBetween = sorted[i].yc - sorted[i].w / 2 - (sorted[i - 1].yc + sorted[i - 1].w / 2);
    if (gapBetween < 0) {
      warnings.push(
        `tread rows at yc ${sorted[i - 1].yc} and ${sorted[i].yc} overlap by ` +
          `${(-gapBetween * 1000).toFixed(1)} mm — there is no circumferential groove between them.`,
      );
    }
  }

  const arc = (2 * Math.PI * dims.odR) / spec.tread.pitches;
  if (spec.tread.gap >= arc * 0.8) {
    warnings.push(
      `tread.gap (${(spec.tread.gap * 1000).toFixed(1)} mm) leaves almost nothing of the ` +
        `${(arc * 1000).toFixed(1)} mm pitch — raise the pitch count or narrow the void.`,
    );
  }

  if (spec.sidewall.brandText !== BRAND_TEXT) {
    warnings.push(
      `sidewall.brandText is ${JSON.stringify(spec.sidewall.brandText)}. No real manufacturer ` +
        `names or logos go on a Fahrenheit tire — ${BRAND_TEXT} and the TORCH programme codes are the only marks.`,
    );
  }

  const triangles = estimateTreadTriangles(spec);
  if (triangles > 400_000) {
    warnings.push(
      `this tread is roughly ${Math.round(triangles / 1000)}k triangles — heavy for a web GLB. ` +
        `Fewer pitches or fewer lateral sub-blocks will bring it down.`,
    );
  }

  return warnings;
}

/** Rough triangle budget for the tread: every slab of every sub-block of every
 *  pitch is a bevelled extrusion. Used to warn before a 40 MB GLB is written. */
export function estimateTreadTriangles(spec: TireSpec): number {
  const slabs = spec.tread.rows.reduce((n, r) => n + r.lat * r.sipes, 0);
  return slabs * spec.tread.pitches * 60;
}

/* ------------------------------------------------------------------ *
 * Canonical form + hash — one implementation, used by the harness and
 * read back out of it by the headless driver, so the manifest hash can
 * never drift between the two.
 * ------------------------------------------------------------------ */

function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalise(value[key]);
    }
    return out;
  }
  return value;
}

/** Key-sorted, whitespace-free JSON. Two specs that mean the same thing
 *  produce the same string regardless of how they were typed. */
export function canonicalSpecJson(spec: TireSpec): string {
  return JSON.stringify(canonicalise(spec));
}

/** SHA-256 of the canonical form, hex. Web Crypto, so the same code runs in
 *  the browser harness and in Node. */
export async function specHash(spec: TireSpec): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalSpecJson(spec));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
