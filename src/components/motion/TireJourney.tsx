"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Group, Texture, Vector3 } from "three";

import { TireViewer, disposeObject3D, type ThreeDStageElement } from "@/components/tire/TireViewer";
import { WATCHDOG_INTERVAL_MS, applyHeroAngle, type OrbitControlsLike } from "@/lib/tire/camera";
import {
  axleOf,
  clamp01,
  easeInOut,
  easeOutExpo,
  mix,
  prefersStillness,
  qualityGovernor,
  rollAngle,
} from "@/lib/tire/roll";

/**
 * One tire, rolling down the homepage.
 *
 * There is a single WebGL stage on this page, in a fixed box. Everything else on
 * the page only marks where the tire should stand: data-tire-slot="hero", "bay"
 * and "rack". Each frame this reads where those slots are and moves the box
 * between them according to the scroll position, and the tire turns on its axle
 * by the distance it covered, so it is really rolling and never sliding.
 *
 * The locked rig is untouched: the camera sits on the approved angle the whole
 * way down, and moving the box does not move the camera. Every position is a
 * pure function of scroll, so scrolling back up plays the story in reverse, and
 * stopping anywhere leaves everything consistent.
 *
 * The story (the section's own steps, src/components/motion/ChangeoverScene):
 *   hero -> rolls down over the ticker -> stands in the bay
 *   "We swap the set"       winter rolls off, summer rolls in
 *   "We rack the other set" summer rolls off, winter rolls into a rack cell
 *   "Next season, repeat"   back out of the rack to the bay, then off the page
 *
 * No WebGL, reduced motion or a weak device: this renders one ordinary still
 * viewer in the hero, the section stays a plain list, and nothing is lost.
 */

type Box = { x: number; y: number; size: number };
type Programme = "winter" | "touring";

/** Scene progress, 0..1, at which each beat starts and ends. */
const BEATS = {
  swap: [0.3, 0.44],
  rack: [0.58, 0.72],
  back: [0.8, 0.9],
  exit: [0.95, 1],
} as const;

/** Scene progress at which each text panel takes over. */
const PANEL_STARTS = [0, 0.14, 0.3, 0.52, 0.76] as const;

/* The arrival along the ground at the very start, in metres, on the far side of
   the rig so it comes towards the camera and seats on the locked pose. */
const ENTRANCE_FROM_X = 1.5;
const ENTRANCE_MS = 1700;

/** Back to the locked angle after somebody has turned the tire by hand. */
const RETURN_MS = 800;

/** How quickly the progress catches up with the scrollbar. This is the tire's inertia. */
const SCROLL_DAMPING = 9;

/** Radians a second while nothing else is turning it. */
const IDLE_RATE = 0.2;

/** A jump this big is the changeover's cut from one edge to the other, not travel. */
const TELEPORT = 0.6;

const OFF_SCREEN = 72;

function hasWebGL(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2") ?? canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

/* Two logical cores means a phone that will not hold this at a usable rate. It
   still gets the tire, on the ordinary viewer. */
function tooWeak(): boolean {
  return typeof navigator.hardwareConcurrency === "number" && navigator.hardwareConcurrency <= 2;
}

function slotBox(element: Element): Box {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, size: rect.width };
}

function between(from: Box, to: Box, t: number): Box {
  return { x: mix(from.x, to.x, t), y: mix(from.y, to.y, t), size: mix(from.size, to.size, t) };
}

/** Where the tire is inside the section, and which tire it is. */
function poseIn(p: number, bay: Box, rack: Box, viewport: number): { box: Box; programme: Programme } {
  const offRight: Box = { ...bay, x: viewport + OFF_SCREEN };
  const offLeft: Box = { ...bay, x: -bay.size - OFF_SCREEN };

  const phase = ([from, to]: readonly [number, number]) => clamp01((p - from) / (to - from));

  if (p < BEATS.swap[0]) return { box: bay, programme: "winter" };

  if (p < BEATS.swap[1]) {
    const t = phase(BEATS.swap);
    return t < 0.5
      ? { box: between(bay, offRight, easeInOut(t * 2)), programme: "winter" }
      : { box: between(offLeft, bay, easeInOut((t - 0.5) * 2)), programme: "touring" };
  }

  if (p < BEATS.rack[0]) return { box: bay, programme: "touring" };

  if (p < BEATS.rack[1]) {
    const t = phase(BEATS.rack);
    return t < 0.5
      ? { box: between(bay, offRight, easeInOut(t * 2)), programme: "touring" }
      : { box: between({ ...rack, x: offLeft.x, size: bay.size }, rack, easeInOut((t - 0.5) * 2)), programme: "winter" };
  }

  if (p < BEATS.back[0]) return { box: rack, programme: "winter" };
  if (p < BEATS.back[1]) return { box: between(rack, bay, easeInOut(phase(BEATS.back))), programme: "winter" };
  if (p < BEATS.exit[0]) return { box: bay, programme: "winter" };

  return { box: between(bay, offRight, easeInOut(phase(BEATS.exit))), programme: "winter" };
}

export function TireJourney() {
  const boxRef = useRef<HTMLDivElement>(null);
  /* Set only when the journey cannot run: the ordinary viewer in the hero slot. */
  const [stillSlot, setStillSlot] = useState<HTMLElement | null>(null);

  useEffect(() => {
    const box = boxRef.current;
    const heroSlot = document.querySelector<HTMLElement>('[data-tire-slot="hero"]');
    const bay = document.querySelector<HTMLElement>('[data-tire-slot="bay"]');
    const rack = document.querySelector<HTMLElement>('[data-tire-slot="rack"]');
    const scene = document.querySelector<HTMLElement>("[data-changeover]");
    if (!box || !heroSlot) return;

    if (prefersStillness() || tooWeak() || !hasWebGL() || !bay || !rack || !scene) {
      /* Effect, not render: this depends on the browser, and the server has
         already drawn the slot empty. */
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setStillSlot(heroSlot);
      return;
    }

    let cancelled = false;
    let stage: ThreeDStageElement | null = null;
    let env: Texture | null = null;
    const tires: Partial<Record<Programme, Group>> = {};
    let watchdog: number | undefined;
    let idleHandle: number | undefined;

    const panels = Array.from(scene.querySelectorAll<HTMLElement>("[data-panel]"));
    const ticks = Array.from(scene.querySelectorAll<HTMLElement>("[data-tick]"));
    const overlay = heroSlot.querySelector<HTMLElement>("[data-tire-overlay]");

    /* Switch the section into its pinned form straight away, not when the model
       is ready: it is below the fold now, and it would not be later. */
    scene.setAttribute("data-live", "");
    panels.forEach((panel) => panel.setAttribute("data-rv", "wait"));

    let step = -1;
    const showStep = (next: number) => {
      if (next === step) return;
      step = next;
      scene.dataset.step = String(next);
      panels.forEach((panel, index) => {
        panel.toggleAttribute("data-active", index === next);
        /* Back to waiting and released again, so the type re-runs every time a
           panel comes up, in either scroll direction. */
        panel.setAttribute("data-rv", index === next ? "in" : "wait");
      });
      ticks.forEach((tick, index) => tick.toggleAttribute("data-active", index === next));
    };

    const boot = async () => {
      const [, model] = await Promise.all([
        import("@/lib/tire/three-d-stage.js"),
        import("@/lib/tire/tire-model.js"),
      ]);
      if (cancelled) return;

      stage = document.createElement("three-d-stage") as ThreeDStageElement;
      stage.style.width = "100%";
      stage.style.height = "100%";
      box.appendChild(stage);

      const { THREE, renderer, scene: world, camera, controls } = await stage.ready;
      if (cancelled) return;

      // The sidewall lettering is drawn into a canvas: wait for the real faces.
      try {
        await document.fonts.ready;
      } catch {
        /* no Font Loading API: build with whatever has resolved */
      }
      if (cancelled) return;

      env = model.studioEnvironment(THREE, renderer);
      world.environment = null;

      const winter = model.buildTire(THREE, { pattern: "winter", envMap: env });
      stage.setObject(winter);
      tires.winter = winter;

      const centre: Vector3 = new THREE.Box3().setFromObject(winter).getCenter(new THREE.Vector3());
      applyHeroAngle(camera, controls, centre);
      const heroPosition = camera.position.clone();

      /* The page scrolls through the tire here, so the wheel must stay the
         page's. Drag turns it, and letting go returns it to the locked angle. */
      const orbit = controls as unknown as OrbitControlsLike & {
        enableZoom: boolean;
        enablePan: boolean;
        addEventListener: (type: string, listener: () => void) => void;
      };
      orbit.enableZoom = false;
      orbit.enablePan = false;

      let dragging = false;
      let returning: { from: Vector3; at: number } | null = null;
      orbit.addEventListener("start", () => {
        dragging = true;
        returning = null;
      });
      orbit.addEventListener("end", () => {
        dragging = false;
        returning = { from: camera.position.clone(), at: performance.now() };
      });

      let interactive = false;
      const setInteractive = (on: boolean) => {
        if (on === interactive) return;
        interactive = on;
        stage?.setInteractive(on);
        /* A vertical swipe over the tire is still the page's. */
        renderer.domElement.style.touchAction = on ? "pan-y" : "auto";
      };
      stage.setInteractive(false);

      /* The second tire waits for a quiet moment: it is ~100k triangles and two
         4096px canvases to build, which is not something to do mid-scroll. */
      const buildSummer = () => {
        if (cancelled || !env) return;
        const touring = model.buildTire(THREE, { pattern: "touring", envMap: env });
        touring.traverse((node) => {
          if ((node as { isMesh?: boolean }).isMesh) {
            node.castShadow = true;
            node.receiveShadow = true;
          }
        });
        touring.visible = false;
        world.add(touring);
        tires.touring = touring;
      };
      idleHandle =
        typeof window.requestIdleCallback === "function"
          ? window.requestIdleCallback(buildSummer, { timeout: 2500 })
          : window.setTimeout(buildSummer, 1500);

      /* The box is square and as large as the largest place the tire stands, so
         it only ever scales down and stays sharp. */
      const fit = () => {
        const size = Math.ceil(Math.max(heroSlot.getBoundingClientRect().width, bay.getBoundingClientRect().width));
        box.style.width = `${size}px`;
        box.style.height = `${size}px`;
        return size;
      };
      let boxSize = fit();
      const resize = new ResizeObserver(() => {
        boxSize = fit();
      });
      resize.observe(heroSlot);
      resize.observe(bay);
      cleanupResize = () => resize.disconnect();

      let smoothY = window.scrollY;
      let previousSmooth = smoothY;
      let previousX: number | null = null;
      let angle = 0;
      let last = performance.now();
      const enteredAt = last;
      let wasShown = false;
      let idleTick = 0;
      const governor = qualityGovernor(renderer);

      const frame = () => {
        const now = performance.now();
        const dt = Math.min((now - last) / 1000, 0.1);
        last = now;

        const rawY = window.scrollY;
        smoothY += (rawY - smoothY) * (1 - Math.exp(-dt * SCROLL_DAMPING));
        if (Math.abs(rawY - smoothY) < 0.05) smoothY = rawY;
        const lag = rawY - smoothY;

        const viewportH = window.innerHeight;
        const viewportW = document.documentElement.clientWidth;

        const sceneRect = scene.getBoundingClientRect();
        const sceneTop = sceneRect.top + lag;
        const p = clamp01(-sceneTop / Math.max(1, sceneRect.height - viewportH));
        /* Leaves the hero as the section comes up the screen, and lands on the
           bay exactly as the section pins. */
        const travel = clamp01((viewportH * 0.85 - sceneTop) / (viewportH * 0.85));

        const bayBox = slotBox(bay);
        const inScene = poseIn(p, bayBox, slotBox(rack), viewportW);
        const pose = travel < 1 ? between(slotBox(heroSlot), bayBox, easeInOut(travel)) : inScene.box;
        const programme: Programme = travel < 1 ? "winter" : inScene.programme;

        /* Which panel is up. */
        let panel = 0;
        PANEL_STARTS.forEach((start, index) => {
          if (p >= start) panel = index;
        });
        showStep(panel);
        /* The rack is up from the moment the summer set rolls off until the
           winter set is nearly back in the bay. */
        scene.toggleAttribute("data-racked", p > BEATS.rack[0] + 0.05 && p < BEATS.back[1] - 0.03);

        if (overlay) overlay.style.opacity = String(clamp01(1 - travel * 5));

        /* Past the end there is nothing to draw until somebody scrolls back. */
        const shown = p < 1 && pose.y < viewportH && pose.y + pose.size > 0;
        box.style.visibility = shown ? "visible" : "hidden";
        if (!shown) {
          wasShown = false;
          previousSmooth = smoothY;
          previousX = null;
          return;
        }
        if (!wasShown) {
          wasShown = true;
          previousX = null;
        }

        box.style.transform = `translate3d(${pose.x}px, ${pose.y}px, 0) scale(${pose.size / boxSize})`;

        /* Rolling, not sliding: the axle turns by the distance covered at the
           size the tire is on screen, plus a little for the scroll itself so it
           keeps turning while it stands in a pinned bay. */
        const radius = Math.max(1, (pose.size * 0.91) / 2);
        const centreX = pose.x + pose.size / 2;
        if (previousX !== null) {
          const moved = centreX - previousX;
          if (Math.abs(moved) < viewportW * TELEPORT) angle += rollAngle(moved, radius);
        }
        previousX = centreX;
        angle += rollAngle(smoothY - previousSmooth, radius * 2.2);
        previousSmooth = smoothY;

        const atRest = Math.abs(rawY - smoothY) < 0.5;
        if (atRest && !dragging) angle -= IDLE_RATE * dt;

        const entrance = clamp01((now - enteredAt) / ENTRANCE_MS);
        const worldX = ENTRANCE_FROM_X * (1 - easeOutExpo(entrance));

        for (const key of ["winter", "touring"] as const) {
          const tire = tires[key];
          if (!tire) continue;
          /* If summer is not built yet, winter stands in rather than a gap. */
          const active = key === programme || (programme === "touring" && !tires.touring && key === "winter");
          tire.visible = active;
          if (!active) continue;
          tire.position.x = worldX;
          const axle = axleOf(tire);
          if (axle) axle.rotation.y = angle + rollAngle(worldX);
        }

        box.style.opacity = String(clamp01(entrance * 6));
        if (entrance > 0.2) heroSlot.setAttribute("data-ready", "");

        /* Only at rest in the hero can the tire be turned by hand. */
        setInteractive(travel === 0 && entrance >= 1);
        if (travel > 0 && (dragging || returning)) {
          dragging = false;
          returning = null;
          applyHeroAngle(camera, controls, centre);
        }
        if (returning) {
          const t = clamp01((now - returning.at) / RETURN_MS);
          camera.position.lerpVectors(returning.from, heroPosition, easeInOut(t));
          camera.lookAt(centre);
          if (t >= 1) {
            returning = null;
            applyHeroAngle(camera, controls, centre);
          }
        } else {
          controls.update();
        }

        /* At rest the tire only creeps round, so half the frames are plenty:
           somebody filling in the finder should not be spinning their fans. */
        const idling = atRest && !dragging && !returning && entrance >= 1;
        idleTick += 1;
        if (idling && idleTick % 2 === 0) return;

        governor(dt);
        renderer.render(world, camera);
      };

      renderer.setAnimationLoop(frame);

      let seen = -1;
      watchdog = window.setInterval(() => {
        // requestAnimationFrame can stop and not come back while offscreen.
        if (renderer.info.render.frame === seen) {
          renderer.setAnimationLoop(frame);
          frame();
        }
        seen = renderer.info.render.frame;
      }, WATCHDOG_INTERVAL_MS);
    };

    let cleanupResize: (() => void) | undefined;

    /* After first paint: the headline and the finder come before the geometry. */
    const start = () => {
      boot().catch((error: unknown) => {
        if (cancelled) return;
        console.error("TireJourney: the stage failed to start", error);
        scene.removeAttribute("data-live");
        setStillSlot(heroSlot);
      });
    };
    const startHandle = window.setTimeout(start, 60);

    return () => {
      cancelled = true;
      window.clearTimeout(startHandle);
      if (watchdog !== undefined) window.clearInterval(watchdog);
      if (idleHandle !== undefined) {
        if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idleHandle);
        window.clearTimeout(idleHandle);
      }
      cleanupResize?.();
      scene.removeAttribute("data-live");
      for (const tire of Object.values(tires)) {
        if (tire) disposeObject3D(tire, env);
      }
      env?.dispose();
      if (stage) {
        stage.dispose();
        stage.remove();
      }
    };
  }, []);

  return (
    <>
      <div
        ref={boxRef}
        aria-hidden="true"
        data-rv-off
        className="pointer-events-none fixed top-0 left-0 z-30 origin-top-left"
        style={{ opacity: 0, willChange: "transform" }}
      />
      {stillSlot
        ? createPortal(<TireViewer pattern="winter" height="100%" rolling={false} />, stillSlot)
        : null}
    </>
  );
}
