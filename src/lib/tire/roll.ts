/**
 * Rolling the tire without touching the locked rig.
 *
 * The camera and the lights are approved and do not move (see ./camera.ts). The
 * tire can still turn on its own axle, because that is what a tire does, and a
 * tire turning under a fixed camera is still the same object on the same set at
 * the same angle. So all motion goes through here, and every rest state is the
 * exact pose buildTire() returned: position zero, rotation zero.
 *
 * buildTire() nests the lathe in a group named "assembly" with rotation.x set to
 * 90deg. Euler order XYZ applies Y before X, so rotation.y on that group is a
 * turn about the lathe's own axis, which is the axle. Its world axis is +Z, so a
 * positive angle reads as anticlockwise from the camera's side, and rolling
 * towards +X on the ground means a NEGATIVE angle. The geometry itself is not
 * touched: the same 100k triangles, only the group's matrix changes.
 */

import type { Object3D, WebGLRenderer } from "three";

/** Overall radius of the reference 225/65R17, in metres. */
export const TIRE_RADIUS_M = 0.362;

const AXLE_GROUP = "assembly";

export function axleOf(tire: Object3D): Object3D | null {
  return tire.getObjectByName(AXLE_GROUP) ?? null;
}

/** Roll without slipping: how far the axle turns for a distance along the ground. */
export function rollAngle(distance: number, radius: number = TIRE_RADIUS_M): number {
  return -distance / radius;
}

/** The stop every entrance eases into: quick, then seated. */
export function easeOutExpo(t: number): number {
  return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t);
}

export function easeInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

export function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

export function mix(from: number, to: number, t: number): number {
  return from + (to - from) * t;
}

/**
 * Keeps a moving tire moving on a weak GPU, which matters more than its last
 * pixel. Watches the frame time, and if it stays slow, steps the pixel ratio down
 * and refreshes the shadow less often. The camera, lights and materials never
 * change: this only ever trades sharpness. Call it once per rendered frame.
 */
export function qualityGovernor(renderer: WebGLRenderer): (dtSeconds: number) => void {
  const STEPS = [1.5, 1.25, 1];
  let step = -1;
  let slow = 0;
  let frames = 0;

  return (dtSeconds) => {
    frames += 1;
    /* Slower than ~35fps, sustained. A single long frame is a hiccup, not a trend. */
    slow = dtSeconds > 0.028 ? slow + 1 : Math.max(0, slow - 1);
    if (slow >= 40 && step < STEPS.length - 1) {
      step += 1;
      slow = 0;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, STEPS[step] ?? 1));
    }
    if (step >= 0) {
      renderer.shadowMap.autoUpdate = false;
      if (frames % 4 === 0) renderer.shadowMap.needsUpdate = true;
    }
  };
}

/** Whether this visitor gets the moving tire at all. */
export function prefersStillness(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}
