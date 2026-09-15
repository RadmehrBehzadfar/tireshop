"use client";

import * as React from "react";
import * as THREE from "three";
/* Real package paths, not the design bundle's `three/addons/*` specifiers:
   there is no HTML import map inside Turbopack. Same rewrite as ./three-d-stage.js. */
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";

import { Button, Card, Chip, Rule, SpecBadge } from "@/components/ui";
import {
  GROUND_SHADOW,
  HERO_CAMERA,
  RENDERER_SETTINGS,
  STUDIO_LIGHTS,
  applyHeroAngle,
} from "@/lib/tire/camera";
import {
  BUILD_TIRE_OPTS_VERSION,
  buildTire,
  studioEnvironment,
} from "@/lib/tire/tire-model";
import {
  HERO_STILL,
  STILL_LONG_EDGE,
  STILL_PIXEL_RATIO,
  canonicalSpecJson,
  deriveDims,
  dimsOverrideFor,
  lintTireSpec,
  loadSpeedCode,
  photoUrl,
  resolveTreadRows,
  sidewallMarkLine,
  sizeCode,
  sizeSlug,
  specHash,
  type StillSpec,
  type TireDims,
  type TireSpec,
} from "@/lib/tire/spec";

/* ------------------------------------------------------------------ *
 * The headless contract
 * ------------------------------------------------------------------ */

export interface StillResult {
  name: string;
  dataUrl: string;
}

export interface BakeMeta {
  sku: string;
  displayName: string;
  size: { code: string; loadSpeed: string; width: number; aspect: number; rim: number };
  specHash: string;
  canonicalSpec: string;
  dims: TireDims;
  /** `reference` means tire-model.js built with its own untouched constants. */
  dimsSource: "reference" | "derived";
  model: {
    optsVersion: number;
    rootName: string;
    basePattern: string;
    programmeCode: string;
    pitches: number;
    gap: number;
    triangles: number;
  };
  camera: StillSpec[];
  lighting: typeof STUDIO_LIGHTS;
  renderer: typeof RENDERER_SETTINGS;
  groundShadow: typeof GROUND_SHADOW;
  still: { longEdge: number; pixelRatio: number; format: string; transparent: boolean };
  warnings: string[];
}

export interface BakeApi {
  /** Resolves once the model is built and every map is applied. */
  ready: Promise<void>;
  spec: TireSpec;
  meta: () => BakeMeta;
  stills: () => Promise<StillResult[]>;
  glb: () => Promise<Uint8Array>;
  /** The same bytes, base64 — an ArrayBuffer does not survive page.evaluate. */
  glbBase64: () => Promise<string>;
}

declare global {
  interface Window {
    __bake?: BakeApi;
  }
}

/* ------------------------------------------------------------------ *
 * Locked framing
 * ------------------------------------------------------------------ */

/* camera.ts is the code-side source of truth for the hero framing and spec.ts
   is the data-side one. Rather than trust them to agree, the still named
   "hero" is always rendered from camera.ts and any drift is reported. */
const LOCKED_HERO: StillSpec = {
  name: HERO_STILL.name,
  azimuth: HERO_CAMERA.azimuthDeg,
  elevation: HERO_CAMERA.elevationDeg,
  distance: HERO_CAMERA.distance,
  fov: HERO_CAMERA.fov,
};

const lockHero = (s: StillSpec): StillSpec => (s.name === LOCKED_HERO.name ? LOCKED_HERO : s);

function heroDriftWarning(stills: StillSpec[]): string | null {
  const authored = stills.find((s) => s.name === LOCKED_HERO.name);
  if (!authored) return null;
  const same =
    authored.azimuth === LOCKED_HERO.azimuth &&
    authored.elevation === LOCKED_HERO.elevation &&
    authored.distance === LOCKED_HERO.distance &&
    authored.fov === LOCKED_HERO.fov;
  return same
    ? null
    : "The spec's hero angle differs from the locked one in camera.ts. camera.ts won — every asset in the kit has to be shot from the same place.";
}

function placeCamera(camera: THREE.PerspectiveCamera, centre: THREE.Vector3, still: StillSpec) {
  const az = (still.azimuth * Math.PI) / 180;
  const el = (still.elevation * Math.PI) / 180;
  camera.fov = still.fov;
  camera.position.set(
    centre.x + Math.sin(az) * Math.cos(el) * still.distance,
    centre.y + Math.sin(el) * still.distance,
    centre.z + Math.cos(az) * Math.cos(el) * still.distance,
  );
  camera.near = Math.max(still.distance / 100, 0.01);
  camera.far = still.distance * 100;
  camera.updateProjectionMatrix();
  camera.lookAt(centre);
}

/* ------------------------------------------------------------------ *
 * Determinism
 * ------------------------------------------------------------------ */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* tire-model.js scatters Math.random through the sidewall grain and the
   brushed-aluminium map. Seeding it from the spec hash is the whole reason two
   bakes of one spec come back identical instead of merely similar. */
function withSeededRandom<T>(seed: number, fn: () => T): T {
  const real = Math.random;
  Math.random = mulberry32(seed);
  try {
    return fn();
  } finally {
    Math.random = real;
  }
}

/* ------------------------------------------------------------------ *
 * Fonts
 * ------------------------------------------------------------------ */

const CANVAS_FONT_FAMILIES = [
  { literal: "Archivo", cssVar: "--font-archivo" },
  { literal: "Barlow", cssVar: "--font-barlow" },
  { literal: "JetBrains Mono", cssVar: "--font-jetbrains-mono" },
] as const;

const firstFamily = (value: string) =>
  (value.split(",")[0] ?? "").trim().replace(/^['"]|['"]$/g, "");

function faceRulesFor(family: string): CSSFontFaceRule[] {
  const found: CSSFontFaceRule[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue; // cross-origin stylesheet, nothing of ours lives there
    }
    for (const rule of Array.from(rules)) {
      if (rule instanceof CSSFontFaceRule && firstFamily(rule.style.fontFamily) === family) {
        found.push(rule);
      }
    }
  }
  return found;
}

/* next/font self-hosts each family under a generated name (`__Archivo_a1b2c3`)
   and points a CSS variable at it. tire-model.js draws the moulded sidewall
   lettering onto a canvas using the literal names, and a canvas cannot read a
   CSS variable — so the same faces are re-registered under the literal names
   here. Skip this and FAHRENHEIT and 225/65R17 come out in a system fallback. */
async function ensureCanvasFonts(): Promise<string[]> {
  const warnings: string[] = [];
  const root = getComputedStyle(document.documentElement);

  for (const { literal, cssVar } of CANVAS_FONT_FAMILIES) {
    try {
      const generated = firstFamily(root.getPropertyValue(cssVar));
      const rules = generated ? faceRulesFor(generated) : [];
      if (rules.length === 0) {
        warnings.push(
          `No @font-face rule found for ${literal} (${cssVar}). The moulded sidewall lettering will render in a fallback face.`,
        );
        continue;
      }
      for (const rule of rules) {
        const src = rule.style.getPropertyValue("src");
        if (!src) continue;
        const face = new FontFace(literal, src, {
          weight: rule.style.getPropertyValue("font-weight") || "400",
          style: rule.style.getPropertyValue("font-style") || "normal",
        });
        document.fonts.add(await face.load());
      }
      await document.fonts.load(`900 96px "${literal}"`);
      await document.fonts.load(`500 58px "${literal}"`);
    } catch (err) {
      warnings.push(
        `Could not register ${literal} for canvas use: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return warnings;
}

/* ------------------------------------------------------------------ *
 * Photos → surface detail
 * ------------------------------------------------------------------ */

/** Square working size for a photo-derived map. */
const PHOTO_MAP_SIZE = 1024;
/** Blur radius the local mean is taken over, in working pixels. */
const PHOTO_HIGHPASS_BLUR = 7;
/** How hard the remaining detail is pushed once the mean is gone. */
const PHOTO_HIGHPASS_GAIN = 2.4;
/** Strength of the grain composited into the carcass's moulded sidewall map. */
const SIDEWALL_GRAIN_ALPHA = 0.55;
/* ExtrudeGeometry lays the tread block's UVs out in local metres, so `repeat`
   here is a scale, not a tile count: a block is ~25 mm across, and 160 puts
   about four passes of the photo over it — grain, not features. */
const TREAD_PHOTO_REPEAT = 160;

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`could not load ${url}`));
    img.src = url;
  });
}

/** Local mean removed, so only grain and moulding relief survive and flat
 *  areas come out mid-grey — exactly what an `overlay` composite ignores. */
function highPass(img: HTMLImageElement): HTMLCanvasElement {
  const S = PHOTO_MAP_SIZE;
  const sharp = document.createElement("canvas");
  sharp.width = sharp.height = S;
  const sc = sharp.getContext("2d", { willReadFrequently: true })!;
  sc.filter = "grayscale(1)";
  sc.drawImage(img, 0, 0, S, S);

  const blurred = document.createElement("canvas");
  blurred.width = blurred.height = S;
  const bc = blurred.getContext("2d", { willReadFrequently: true })!;
  bc.filter = `grayscale(1) blur(${PHOTO_HIGHPASS_BLUR}px)`;
  bc.drawImage(img, 0, 0, S, S);

  const detail = sc.getImageData(0, 0, S, S);
  const mean = bc.getImageData(0, 0, S, S);
  for (let i = 0; i < detail.data.length; i += 4) {
    const v = 128 + (detail.data[i] - mean.data[i]) * PHOTO_HIGHPASS_GAIN;
    const c = v < 0 ? 0 : v > 255 ? 255 : v;
    detail.data[i] = detail.data[i + 1] = detail.data[i + 2] = c;
    detail.data[i + 3] = 255;
  }
  sc.filter = "none";
  sc.putImageData(detail, 0, 0);
  return sharp;
}

/** `overlay` leaves the destination untouched wherever the source is mid-grey,
 *  so the moulded ribs and lettering survive and only the grain is added. */
function overlayGrain(
  target: HTMLCanvasElement,
  grain: HTMLCanvasElement,
  alpha: number,
  tilesX: number,
  tilesY: number,
) {
  const ctx = target.getContext("2d")!;
  ctx.save();
  ctx.globalCompositeOperation = "overlay";
  ctx.globalAlpha = alpha;
  const w = target.width / tilesX;
  const h = target.height / tilesY;
  for (let x = 0; x < tilesX; x++) {
    for (let y = 0; y < tilesY; y++) ctx.drawImage(grain, x * w, y * h, w, h);
  }
  ctx.restore();
}

function findMaterial(root: THREE.Object3D, meshName: string): THREE.MeshStandardMaterial | null {
  const found: THREE.MeshStandardMaterial[] = [];
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (o.name !== meshName || !mesh.isMesh) return;
    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
      | THREE.MeshStandardMaterial
      | undefined;
    if (mat?.isMeshStandardMaterial) found.push(mat);
  });
  return found[0] ?? null;
}

/** Returns the textures it created, for the caller to dispose. */
async function applyPhotoMaps(
  root: THREE.Object3D,
  spec: TireSpec,
  warnings: string[],
): Promise<THREE.Texture[]> {
  const created: THREE.Texture[] = [];
  if (!spec.maps) return created;

  if (spec.maps.sidewallPhoto) {
    const url = photoUrl(spec.maps.sidewallPhoto);
    try {
      const grain = highPass(await loadImage(url));
      const bumpMap = findMaterial(root, "tire_carcass")?.bumpMap;
      const canvas = bumpMap?.image as HTMLCanvasElement | undefined;
      if (bumpMap && typeof canvas?.getContext === "function") {
        // 4096 × 1024: eight square tiles across the circumference, two down.
        overlayGrain(canvas, grain, SIDEWALL_GRAIN_ALPHA, 8, 2);
        bumpMap.needsUpdate = true;
      } else {
        warnings.push("The carcass has no bump canvas to composite the sidewall photo into.");
      }
    } catch (err) {
      warnings.push(`Sidewall photo skipped — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (spec.maps.treadPhoto) {
    const url = photoUrl(spec.maps.treadPhoto);
    try {
      const tread = findMaterial(root, "tread_blocks");
      if (tread) {
        const texture = new THREE.CanvasTexture(highPass(await loadImage(url)));
        texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
        texture.repeat.set(TREAD_PHOTO_REPEAT, TREAD_PHOTO_REPEAT);
        texture.anisotropy = 8;
        tread.bumpMap = texture;
        tread.bumpScale = 0.6;
        tread.needsUpdate = true;
        created.push(texture);
      } else {
        warnings.push("No tread_blocks material to hang the tread photo on.");
      }
    } catch (err) {
      warnings.push(`Tread photo skipped — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return created;
}

/* ------------------------------------------------------------------ *
 * Bump → normal, for export only
 * ------------------------------------------------------------------ */

/** Multiplies the material's own bumpScale. Tuned by eye so the relief in an
 *  exported GLB reads like the bump-mapped preview it came from. */
const NORMAL_FROM_BUMP_GAIN = 1.5;

function normalFromBump(source: HTMLCanvasElement, strength: number): HTMLCanvasElement {
  const w = source.width;
  const h = source.height;
  const src = source.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, w, h).data;
  const out = document.createElement("canvas");
  out.width = w;
  out.height = h;
  const ctx = out.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  const at = (x: number, y: number) => src[(((y + h) % h) * w + ((x + w) % w)) * 4] / 255;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      /* Canvas rows run downward while the texture's v axis runs upward
         (flipY), so d/dv is -d/dy_canvas — and the normal's own minus sign
         cancels it back to a plain +dy here. */
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const len = Math.hypot(dx, dy, 1);
      const i = (y * w + x) * 4;
      img.data[i] = ((-dx / len) * 0.5 + 0.5) * 255;
      img.data[i + 1] = ((dy / len) * 0.5 + 0.5) * 255;
      img.data[i + 2] = ((1 / len) * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

/* glTF has no bump map — an exporter simply drops one, which would ship a tire
   with dead-flat sidewall lettering. Every bump map is converted to a normal
   map for the duration of the export and put back afterwards, so the stills
   keep the locked bump-mapped look and the GLB still carries the relief. */
function swapBumpForNormal(root: THREE.Object3D): () => void {
  const undo: Array<() => void> = [];
  const seen = new Set<THREE.Material>();

  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const entry of list) {
      const mat = entry as THREE.MeshStandardMaterial;
      if (!mat || seen.has(mat) || !mat.bumpMap) continue;
      seen.add(mat);
      const canvas = mat.bumpMap.image as HTMLCanvasElement | undefined;
      if (typeof canvas?.getContext !== "function") continue;

      const bumpMap = mat.bumpMap;
      const bumpScale = mat.bumpScale;
      const normal = new THREE.CanvasTexture(
        normalFromBump(canvas, bumpScale * NORMAL_FROM_BUMP_GAIN),
      );
      normal.wrapS = bumpMap.wrapS;
      normal.wrapT = bumpMap.wrapT;
      normal.repeat.copy(bumpMap.repeat);
      normal.anisotropy = bumpMap.anisotropy;

      mat.bumpMap = null;
      mat.normalMap = normal;
      mat.needsUpdate = true;

      undo.push(() => {
        mat.normalMap = null;
        mat.bumpMap = bumpMap;
        mat.bumpScale = bumpScale;
        mat.needsUpdate = true;
        normal.dispose();
      });
    }
  });

  return () => undo.forEach((fn) => fn());
}

/* ------------------------------------------------------------------ *
 * Small utilities
 * ------------------------------------------------------------------ */

function countTriangles(root: THREE.Object3D): number {
  let total = 0;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const pos = mesh.geometry.getAttribute("position");
    if (!pos) return;
    total += (mesh.geometry.index ? mesh.geometry.index.count : pos.count) / 3;
  });
  return Math.round(total);
}

function disposeTree(root: THREE.Object3D) {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const entry of list) {
      const mat = entry as THREE.MeshStandardMaterial | undefined;
      if (!mat) continue;
      mat.bumpMap?.dispose();
      mat.normalMap?.dispose();
      mat.roughnessMap?.dispose();
      mat.map?.dispose();
      mat.dispose();
    }
  });
}

function toBase64(bytes: Uint8Array): string {
  // btoa takes a binary string, and spreading a multi-megabyte array blows the
  // argument limit — hence the fixed-size chunks.
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function dataUrlToBlob(dataUrl: string): Blob {
  const [head, body] = dataUrl.split(",");
  const type = /:(.*?);/.exec(head)?.[1] ?? "image/png";
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

const formatBytes = (n: number) =>
  n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;

/* ------------------------------------------------------------------ *
 * The rig
 * ------------------------------------------------------------------ */

interface Rig {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  root: THREE.Group;
  centre: THREE.Vector3;
  previewCamera: THREE.PerspectiveCamera;
  /** Separate from the preview camera so orbiting can never reach a still. */
  bakeCamera: THREE.PerspectiveCamera;
  controls: OrbitControls;
  env: THREE.Texture;
  extraTextures: THREE.Texture[];
  host: HTMLDivElement;
}

async function captureStills(rig: Rig, spec: TireSpec): Promise<StillResult[]> {
  const { renderer, scene, bakeCamera, centre } = rig;
  const previousRatio = renderer.getPixelRatio();
  const previousSize = renderer.getSize(new THREE.Vector2());

  const cssSize = STILL_LONG_EDGE / STILL_PIXEL_RATIO;
  renderer.setPixelRatio(STILL_PIXEL_RATIO);
  renderer.setSize(cssSize, cssSize, false); // false: leave the canvas's CSS box alone
  bakeCamera.aspect = 1;

  try {
    const out: StillResult[] = [];
    for (const still of spec.output.stills) {
      placeCamera(bakeCamera, centre, lockHero(still));
      renderer.render(scene, bakeCamera);
      out.push({ name: still.name, dataUrl: renderer.domElement.toDataURL("image/png") });
    }
    return out;
  } finally {
    renderer.setPixelRatio(previousRatio);
    renderer.setSize(previousSize.x, previousSize.y, false);
  }
}

/* The concrete ArrayBuffer parameter is what lets the bytes go straight into a
   Blob — a Uint8Array over an ArrayBufferLike could be shared memory, which
   BlobPart will not take. */
async function exportGlb(rig: Rig): Promise<Uint8Array<ArrayBuffer>> {
  const restore = swapBumpForNormal(rig.root);
  try {
    const result = await new GLTFExporter().parseAsync(rig.root, {
      binary: true,
      maxTextureSize: 4096,
    });
    return new Uint8Array(result as ArrayBuffer);
  } finally {
    restore();
  }
}

/* ------------------------------------------------------------------ *
 * Component
 * ------------------------------------------------------------------ */

type Phase = "building" | "ready" | "error";

export function BakeClient({ spec }: { spec: TireSpec }) {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const rigRef = React.useRef<Rig | null>(null);

  const [phase, setPhase] = React.useState<Phase>("building");
  const [message, setMessage] = React.useState("Building geometry…");
  const [warnings, setWarnings] = React.useState<string[]>([]);
  const [meta, setMeta] = React.useState<BakeMeta | null>(null);
  const [stills, setStills] = React.useState<StillResult[]>([]);
  const [glbSize, setGlbSize] = React.useState<number | null>(null);
  const [busy, setBusy] = React.useState<"glb" | "stills" | null>(null);

  const dims = React.useMemo(() => deriveDims(spec.size), [spec.size]);

  React.useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let alive = true;
    let resolveReady: () => void = () => {};
    let rejectReady: (err: unknown) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Strict Mode builds and tears this down twice in dev; the discarded
    // promise must not surface as an unhandled rejection.
    ready.catch(() => {});

    const collected: string[] = [];
    const cleanupExtras: Array<() => void> = [];

    // `host` is a parameter rather than a capture: a hoisted declaration does
    // not inherit the enclosing scope's null check.
    async function build(host: HTMLDivElement) {
      const hash = await specHash(spec);
      const seed = parseInt(hash.slice(0, 8), 16);

      collected.push(...(await ensureCanvasFonts()));
      if (!alive) return;

      const heroDrift = heroDriftWarning(spec.output.stills);
      if (heroDrift) collected.push(heroDrift);

      // Read defensively: restoring the pristine design-bundle tire-model.js
      // would leave this export missing rather than merely stale.
      const optsVersion = Number(BUILD_TIRE_OPTS_VERSION) || 0;
      const override = dimsOverrideFor(spec.size);
      if (optsVersion < 2) {
        collected.push(
          "tire-model.js does not accept build overrides (BUILD_TIRE_OPTS_VERSION < 2). This bake " +
            "is the reference 225/65R17 with the stock tread — not the spec. Do not ship it.",
        );
      }

      /* Transparent clear: the listing pages composite these stills on Void
         themselves. The ShadowMaterial ground still writes its alpha, so the
         contact shadow survives the transparency. */
      const renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: true,
        preserveDrawingBuffer: true,
      });
      renderer.setPixelRatio(
        Math.min(window.devicePixelRatio || 1, RENDERER_SETTINGS.maxPixelRatio),
      );
      renderer.setClearAlpha(0);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = RENDERER_SETTINGS.toneMappingExposure;
      renderer.domElement.className = "block h-full w-full bg-void";
      host.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      scene.background = null;

      const L = STUDIO_LIGHTS;
      scene.add(new THREE.HemisphereLight(L.hemisphere.sky, L.hemisphere.ground, L.hemisphere.intensity));
      const key = new THREE.DirectionalLight(L.key.color, L.key.intensity);
      key.position.set(...L.key.position);
      key.castShadow = true;
      key.shadow.mapSize.set(L.key.shadowMapSize, L.key.shadowMapSize);
      key.shadow.bias = L.key.shadowBias;
      key.shadow.radius = L.key.shadowRadius;
      scene.add(key);
      const rim = new THREE.DirectionalLight(L.rim.color, L.rim.intensity);
      rim.position.set(...L.rim.position);
      scene.add(rim);
      const under = new THREE.DirectionalLight(L.under.color, L.under.intensity);
      under.position.set(...L.under.position);
      scene.add(under);

      const ground = new THREE.Mesh(
        new THREE.PlaneGeometry(200, 200),
        new THREE.ShadowMaterial({ opacity: GROUND_SHADOW.opacity }),
      );
      ground.rotation.x = -Math.PI / 2;
      ground.receiveShadow = true;
      scene.add(ground);

      const env = studioEnvironment(THREE, renderer);

      const root = withSeededRandom(seed, () =>
        buildTire(THREE, {
          pattern: spec.tread.basePattern,
          envMap: env,
          dims: override ?? undefined,
          patternOverride: {
            pitches: spec.tread.pitches,
            gap: spec.tread.gap,
            rows: resolveTreadRows(spec.tread, dims),
            code: spec.sidewall.programmeCode,
          },
          sidewall: {
            brandText: spec.sidewall.brandText,
            sizeText: `${sizeCode(spec.size)}  ${loadSpeedCode(spec.size)}`,
            markLine: sidewallMarkLine(spec),
          },
          name: `fahrenheit_${sizeSlug(spec.size)}_${spec.sku}`,
        }),
      );
      root.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = true;
          mesh.receiveShadow = true;
        }
      });
      scene.add(root);

      const created = await applyPhotoMaps(root, spec, collected);
      if (!alive) {
        // Unmounted mid-build (Strict Mode does this on every dev mount), and
        // the rig ref was never set, so the teardown below cannot reach any of
        // this. Browsers cap live WebGL contexts, hence forceContextLoss.
        disposeTree(root);
        created.forEach((t) => t.dispose());
        env.dispose();
        renderer.dispose();
        renderer.forceContextLoss();
        renderer.domElement.remove();
        return;
      }

      const box = new THREE.Box3().setFromObject(root);
      const centre = box.getCenter(new THREE.Vector3());
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      ground.position.y = box.min.y;
      const span = sphere.radius * 3;
      key.shadow.camera.left = -span;
      key.shadow.camera.right = span;
      key.shadow.camera.top = span;
      key.shadow.camera.bottom = -span;
      key.shadow.camera.updateProjectionMatrix();

      /* The size actually built, checked rather than assumed — a silently
         mis-sized tire is the one failure this pipeline must never ship. The
         carcass is measured rather than the assembly: a tread block is a flat
         slab chorded across the circle, so its corners sit proud of the crown
         by an amount that depends on the pitch count. */
      const carcass = new THREE.Box3();
      root.traverse((o) => {
        if (o.name === "tire_carcass") carcass.setFromObject(o);
      });
      const builtRadius = Math.max(carcass.max.x, -carcass.min.x, carcass.max.y, -carcass.min.y);
      const expectedRadius = dims.odR - dims.treadDepth;
      if (Math.abs(builtRadius - expectedRadius) > 0.002) {
        collected.push(
          `The carcass measures ${(builtRadius * 2000).toFixed(0)} mm across where ` +
            `${sizeCode(spec.size)} wants ${(expectedRadius * 2000).toFixed(0)} mm. The geometry did not take the spec's size.`,
        );
      }

      const previewCamera = new THREE.PerspectiveCamera(HERO_CAMERA.fov, 1, 0.01, 500);
      const bakeCamera = new THREE.PerspectiveCamera(HERO_CAMERA.fov, 1, 0.01, 500);
      const controls = new OrbitControls(previewCamera, renderer.domElement);
      controls.enableDamping = true;
      controls.dampingFactor = 0.08;
      applyHeroAngle(previewCamera, controls, centre);

      const rig: Rig = {
        renderer,
        scene,
        root,
        centre,
        previewCamera,
        bakeCamera,
        controls,
        env,
        extraTextures: created,
        host,
      };
      rigRef.current = rig;

      const fit = () => {
        const w = host.clientWidth || 1;
        const h = host.clientHeight || 1;
        renderer.setSize(w, h, false);
        previewCamera.aspect = w / h;
        previewCamera.updateProjectionMatrix();
      };
      fit();
      const observer = new ResizeObserver(fit);
      observer.observe(host);
      cleanupExtras.push(() => observer.disconnect());

      /* Stills are rendered on demand, so the loop exists only for the
         preview's orbit damping — nothing in the output depends on it. */
      renderer.setAnimationLoop(() => {
        controls.update();
        renderer.render(scene, previewCamera);
      });

      const bakeMeta: BakeMeta = {
        sku: spec.sku,
        displayName: spec.displayName,
        size: {
          code: sizeCode(spec.size),
          loadSpeed: loadSpeedCode(spec.size),
          width: spec.size.width,
          aspect: spec.size.aspect,
          rim: spec.size.rim,
        },
        specHash: hash,
        canonicalSpec: canonicalSpecJson(spec),
        dims,
        dimsSource: override ? "derived" : "reference",
        model: {
          optsVersion,
          rootName: root.name,
          basePattern: spec.tread.basePattern,
          programmeCode: spec.sidewall.programmeCode,
          pitches: spec.tread.pitches,
          gap: spec.tread.gap,
          triangles: countTriangles(root),
        },
        camera: spec.output.stills.map(lockHero),
        lighting: STUDIO_LIGHTS,
        renderer: RENDERER_SETTINGS,
        groundShadow: GROUND_SHADOW,
        still: {
          longEdge: STILL_LONG_EDGE,
          pixelRatio: STILL_PIXEL_RATIO,
          format: "image/png",
          transparent: true,
        },
        warnings: [...lintTireSpec(spec), ...collected],
      };

      window.__bake = {
        ready,
        spec,
        meta: () => bakeMeta,
        stills: () => captureStills(rig, spec),
        glb: () => exportGlb(rig),
        glbBase64: async () => toBase64(await exportGlb(rig)),
      };

      setMeta(bakeMeta);
      setWarnings(bakeMeta.warnings);
      setMessage(`${bakeMeta.model.triangles.toLocaleString()} triangles · single-set lighting`);
      setPhase("ready");
      resolveReady();
    }

    build(host).catch((err) => {
      if (!alive) return;
      setPhase("error");
      setMessage(err instanceof Error ? err.message : String(err));
      rejectReady(err);
    });

    return () => {
      alive = false;
      cleanupExtras.forEach((fn) => fn());
      if (window.__bake?.spec === spec) delete window.__bake;
      const rig = rigRef.current;
      rigRef.current = null;
      if (!rig) return;
      rig.renderer.setAnimationLoop(null);
      rig.controls.dispose();
      disposeTree(rig.root);
      rig.extraTextures.forEach((t) => t.dispose());
      rig.env.dispose();
      rig.renderer.dispose();
      rig.renderer.forceContextLoss();
      rig.renderer.domElement.remove();
    };
  }, [spec, dims]);

  const runStills = React.useCallback(async () => {
    const rig = rigRef.current;
    if (!rig) return;
    setBusy("stills");
    try {
      const shot = await captureStills(rig, spec);
      setStills(shot);
      for (const still of shot) {
        downloadBlob(dataUrlToBlob(still.dataUrl), `${still.name}.png`);
      }
    } finally {
      setBusy(null);
    }
  }, [spec]);

  const runGlb = React.useCallback(async () => {
    const rig = rigRef.current;
    if (!rig) return;
    setBusy("glb");
    try {
      const bytes = await exportGlb(rig);
      setGlbSize(bytes.byteLength);
      downloadBlob(new Blob([bytes], { type: "model/gltf-binary" }), "model.glb");
    } finally {
      setBusy(null);
    }
  }, []);

  const copyManifest = React.useCallback(async () => {
    if (!meta) return;
    await navigator.clipboard.writeText(JSON.stringify(meta, null, 2));
  }, [meta]);

  const rows = resolveTreadRows(spec.tread, dims);

  return (
    <main className="mx-auto flex w-full max-w-[1400px] flex-col gap-s-6 px-s-4 py-s-7 md:px-s-7">
      <header>
        <p className="font-mono text-mono-label text-torch">Studio · Bake</p>
        <h1 className="mt-s-3 text-heading text-chrome">{spec.displayName}</h1>
        <Rule kind="accent" className="mt-s-4" />
        <div className="mt-s-4 flex flex-wrap items-center gap-s-2">
          <SpecBadge label="SKU" value={spec.sku} />
          <SpecBadge label="Size" value={sizeCode(spec.size)} />
          <SpecBadge label="Index" value={loadSpeedCode(spec.size)} />
          <SpecBadge label="Programme" value={spec.sidewall.programmeCode} />
          <SpecBadge label="Pitches" value={spec.tread.pitches} />
          <SpecBadge label="Rows" value={rows.length} />
          {meta && <SpecBadge label="Spec" value={meta.specHash.slice(0, 12)} />}
        </div>
      </header>

      <div className="grid gap-s-4 lg:grid-cols-[minmax(0,1.7fr)_minmax(300px,1fr)]">
        <Card padding="none" className="overflow-hidden">
          <div ref={hostRef} className="h-[min(62vh,620px)] w-full bg-void" />
          <div className="flex items-center gap-s-3 border-t border-edge px-s-5 py-s-3">
            <span
              className={
                phase === "error"
                  ? "font-mono text-mono-label text-torch"
                  : "font-mono text-mono-label text-steel"
              }
            >
              {phase === "building" ? "Building" : phase === "error" ? "Failed" : "Ready"}
            </span>
            <span className="font-mono text-[12px] leading-[16px] text-chrome">{message}</span>
          </div>
        </Card>

        <div className="flex flex-col gap-s-4">
          <Card padding="s-5">
            <p className="font-mono text-mono-label text-steel">Geometry</p>
            <dl className="mt-s-3 grid grid-cols-[auto_1fr] gap-x-s-5 gap-y-s-2 font-mono text-[12px] leading-[18px]">
              <dt className="text-steel">Overall Ø</dt>
              <dd className="text-chrome">{(dims.odR * 2000).toFixed(0)} mm</dd>
              <dt className="text-steel">Bead seat</dt>
              <dd className="text-chrome">{spec.size.rim}&quot; · {(dims.rimR * 2000).toFixed(1)} mm</dd>
              <dt className="text-steel">Section</dt>
              <dd className="text-chrome">{(dims.halfW * 2000).toFixed(0)} mm</dd>
              <dt className="text-steel">Tread width</dt>
              <dd className="text-chrome">{(dims.treadHalf * 2000).toFixed(0)} mm</dd>
              <dt className="text-steel">Void</dt>
              <dd className="text-chrome">{(spec.tread.gap * 1000).toFixed(1)} mm</dd>
              <dt className="text-steel">Dims</dt>
              <dd className="text-chrome">{meta?.dimsSource ?? "—"}</dd>
            </dl>
          </Card>

          <Card padding="s-5">
            <p className="font-mono text-mono-label text-steel">Output</p>
            <div className="mt-s-3 flex flex-wrap gap-s-2">
              {spec.output.glb && <Chip>model.glb</Chip>}
              {spec.output.stills.map((still) => (
                <Chip key={still.name} active={still.name === LOCKED_HERO.name}>
                  {still.name}.png
                </Chip>
              ))}
            </div>
            <p className="mt-s-4 font-mono text-[12px] leading-[18px] text-steel">
              {STILL_LONG_EDGE}px square, transparent, composited on Void by the page.
              {glbSize != null && ` GLB ${formatBytes(glbSize)}.`}
            </p>
          </Card>

          {warnings.length > 0 && (
            <Card padding="s-5">
              <p className="font-mono text-mono-label text-torch">
                {warnings.length} warning{warnings.length === 1 ? "" : "s"}
              </p>
              <ul className="mt-s-3 flex flex-col gap-s-3">
                {warnings.map((warning) => (
                  <li key={warning} className="font-mono text-[12px] leading-[18px] text-chrome">
                    {warning}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-s-3">
        <Button
          onClick={runGlb}
          loading={busy === "glb"}
          disabled={phase !== "ready" || busy !== null}
        >
          Download GLB
        </Button>
        <Button
          variant="secondary"
          onClick={runStills}
          loading={busy === "stills"}
          disabled={phase !== "ready" || busy !== null}
        >
          Download stills
        </Button>
        <Button variant="ghost" onClick={copyManifest} disabled={!meta}>
          Copy manifest
        </Button>
      </div>

      {stills.length > 0 && (
        <section>
          <p className="font-mono text-mono-label text-steel">Baked</p>
          <div className="mt-s-3 flex flex-wrap gap-s-4">
            {stills.map((still) => (
              <figure key={still.name} className="flex flex-col gap-s-2">
                {/* eslint-disable-next-line @next/next/no-img-element -- a data: URL that never leaves the browser */}
                <img
                  src={still.dataUrl}
                  alt={`${spec.displayName}, ${still.name}`}
                  className="h-[180px] w-[180px] border border-edge bg-void object-contain"
                />
                <figcaption className="font-mono text-[12px] text-steel">{still.name}.png</figcaption>
              </figure>
            ))}
          </div>
        </section>
      )}
    </main>
  );
}
