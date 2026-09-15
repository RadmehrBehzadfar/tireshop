/**
 * Fahrenheit Tire — the locked camera and studio set.
 *
 * Every tire in every downstream asset is this object, on this lighting set, at
 * this angle. The values below are approved and in production; they are listed
 * under "Do not change" in designPrototype/README.md. Import them — never
 * retype them into a new scene.
 *
 * The rig inside ./three-d-stage.js carries the same light values as literals
 * rather than importing them from here: that file is plain browser JavaScript so
 * it can be dropped into a static page (as it is in designPrototype) without a
 * TypeScript build. The two must move together — see ./README.md.
 */

import type { PerspectiveCamera, Vector3 } from "three";

/** Keys of the PATTERNS table in ./tire-model.js. */
export type TirePattern = "winter" | "touring" | "allterrain";

/**
 * Structural stand-in for OrbitControls. Kept structural so this module — the
 * one thing a server component can safely import from the tire lib — never
 * reaches into the three.js addon type graph.
 */
export type OrbitControlsLike = {
  target: Vector3;
  autoRotate: boolean;
  enabled: boolean;
  update: () => unknown;
};

/**
 * Three-quarter view: 45° off the wheel axis, tilted down 12°. Outboard wheel
 * face and tread shoulder both readable in one frame.
 */
export const HERO_CAMERA = {
  azimuthDeg: -45,
  elevationDeg: 12,
  distance: 1.3,
  fov: 34,
} as const;

/**
 * One strong warm key from upper-left, a cool rim from behind-right to cut the
 * subject off the near-black ground, minimal ambient. Positions are in metres,
 * y-up, matching the model's real-world scale.
 */
export const STUDIO_LIGHTS = {
  hemisphere: { sky: 0x30404e, ground: 0x0c0f12, intensity: 0.3 },
  key: {
    color: 0xfff1e0,
    intensity: 2.7,
    position: [-4.2, 9.2, 3.2],
    shadowMapSize: 4096,
    shadowBias: -0.0002,
    shadowRadius: 6,
  },
  rim: { color: 0xa9d4ff, intensity: 4.4, position: [6.0, 1.5, -5.2] },
  under: { color: 0x1d2630, intensity: 0.6, position: [1, -4, 2] },
} as const;

export const RENDERER_SETTINGS = {
  toneMapping: "ACESFilmicToneMapping",
  toneMappingExposure: 1.15,
  shadowMapType: "PCFSoftShadowMap",
  /** Above 2× the tread's ~100k triangles cost more than the frame is worth. */
  maxPixelRatio: 2,
} as const;

/** Contact shadow: a ShadowMaterial plane resting at the object's y-minimum. */
export const GROUND_SHADOW = { opacity: 0.34 } as const;

/**
 * requestAnimationFrame is suspended while the canvas is offscreen (an iframe,
 * a collapsed accordion, a background tab), and the loop does not always come
 * back on its own — which leaves a blank canvas. Re-arm on this interval.
 */
export const WATCHDOG_INTERVAL_MS = 400;

/**
 * Snap a camera to the locked framing around `centre`, the geometric centre of
 * the tire. Stops the turntable, as the "Hero angle" control does in the
 * prototype; a caller running an auto-rotate view re-arms it afterwards.
 */
export function applyHeroAngle(
  camera: PerspectiveCamera,
  controls: OrbitControlsLike,
  centre: Vector3,
): void {
  const az = (HERO_CAMERA.azimuthDeg * Math.PI) / 180;
  const el = (HERO_CAMERA.elevationDeg * Math.PI) / 180;
  const d = HERO_CAMERA.distance;
  camera.fov = HERO_CAMERA.fov;
  camera.updateProjectionMatrix();
  controls.target.copy(centre);
  camera.position.set(
    centre.x + Math.sin(az) * Math.cos(el) * d,
    centre.y + Math.sin(el) * d,
    centre.z + Math.cos(az) * Math.cos(el) * d,
  );
  controls.autoRotate = false;
  controls.update();
}
