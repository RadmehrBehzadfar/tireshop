/**
 * Types for ./tire-model.js, which is the design bundle's file with one
 * additive change: the four optional `buildTire` overrides the bake pipeline
 * needs (see docs/PHOTO-TO-TIRE.md). Omit them and the module renders exactly
 * what the bundle always rendered. The geometry itself is untouched and must
 * stay that way. This file is the only place the module's public surface is
 * described — keep it in step with the exports at the bottom of the .js.
 */

import type { Group, Texture, WebGLRenderer } from "three";
import type { TirePattern } from "./camera";

type ThreeModule = typeof import("three");

export interface TireProgramme {
  /** Human label, e.g. "ALL-SEASON TOURING". */
  label: string;
  /** Programme code moulded into the sidewall, e.g. "TORCH A-3". */
  code: string;
  pitches: number;
  gap: number;
  rows: ReadonlyArray<{
    yc: number;
    w: number;
    lat: number;
    sipes: number;
    skew: number;
    stagger: number;
  }>;
}

/**
 * The six hand-authored dimensions the geometry is built from, in metres.
 * Derive them for a size with `deriveDims` in ./spec.ts rather than by hand.
 */
export interface TireDimsOverride {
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

/** The three lines moulded into the sidewall. Defaults reproduce the
 *  reference 225/65R17 exactly. */
export interface SidewallTextOverride {
  brandText?: string;
  /** e.g. `225/65R17  102H` — two spaces, as it is moulded. */
  sizeText?: string;
  /** e.g. `TORCH W-1   M+S   TUBELESS` — three spaces between marks. */
  markLine?: string;
}

export interface BuildTireOptions {
  pattern?: TirePattern;
  envMap?: Texture | null;
  /** Another size. Omit for the reference 225/65R17. */
  dims?: Partial<TireDimsOverride>;
  /** Merged over the chosen programme: pitch count, row layout, void width. */
  patternOverride?: Partial<Pick<TireProgramme, "label" | "code" | "pitches" | "gap">> & {
    rows?: TireProgramme["rows"];
  };
  sidewall?: SidewallTextOverride;
  /** Root group name, which becomes the GLB's scene node name. */
  name?: string;
}

/**
 * A `THREE.Group` named `fahrenheit_225-65R17_<pattern>` (or `opts.name`),
 * standing upright with the tread resting on y=0, in real-world metres. Every
 * mesh and material is named for clean OBJ/GLB export. The caller owns it:
 * dispose the geometry, materials and generated canvas maps when replacing it.
 */
export declare function buildTire(three: ThreeModule, opts?: BuildTireOptions): Group;

/** PMREM studio probe built from emissive boxes — the aluminium needs
 *  something to reflect. One per renderer; share it across builds. */
export declare function studioEnvironment(three: ThreeModule, renderer: WebGLRenderer): Texture;

export declare const patternKeys: TirePattern[];
export declare const patternMeta: Record<TirePattern, TireProgramme>;

/** Capability marker read by the bake harness: version 2 is the first that
 *  honours `dims` / `patternOverride` / `sidewall` / `name`. Without it the
 *  harness would silently bake a 225/65R17 for every spec. */
export declare const BUILD_TIRE_OPTS_VERSION: number;

/** The dimensions used when `opts.dims` is omitted. */
export declare const referenceDims: Readonly<TireDimsOverride>;
