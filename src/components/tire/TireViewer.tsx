"use client";

import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { Ref } from "react";
import type {
  Group,
  Material,
  Mesh,
  Object3D,
  PerspectiveCamera,
  Scene,
  Texture,
  Vector3,
  WebGLRenderer,
} from "three";
import { WATCHDOG_INTERVAL_MS, applyHeroAngle } from "@/lib/tire/camera";
import type { OrbitControlsLike, TirePattern } from "@/lib/tire/camera";
import { axleOf, clamp01, easeOutExpo, prefersStillness, qualityGovernor, rollAngle } from "@/lib/tire/roll";

export type { TirePattern };

type ThreeModule = typeof import("three");
export type TireModelModule = typeof import("@/lib/tire/tire-model.js");

export type StageContext = {
  THREE: ThreeModule;
  renderer: WebGLRenderer;
  scene: Scene;
  camera: PerspectiveCamera;
  controls: OrbitControlsLike;
};

/** The custom element defined by @/lib/tire/three-d-stage.js. */
export interface ThreeDStageElement extends HTMLElement {
  readonly ready: Promise<StageContext>;
  setObject(object: Object3D): void;
  setInteractive(on: boolean): void;
  setAutoRotate(on: boolean): void;
  setToolbarVisible(on: boolean): void;
  snapshot(): string | null;
  exportObj(): Promise<void>;
  exportGlb(): Promise<void>;
  dispose(): void;
}

export type TireViewerHandle = {
  /** Snap the camera back to the locked three-quarter framing. */
  heroAngle: () => void;
  exportObj: () => Promise<void>;
  exportGlb: () => Promise<void>;
  /** PNG data URL of the current frame, or null before the scene is live. */
  snapshot: () => string | null;
};

export type TireViewerProps = {
  pattern?: TirePattern;
  /** Drag to orbit, wheel to zoom, right-drag to pan. */
  interactive?: boolean;
  /** The OBJ + MTL / GLB export buttons. Off in the app; on for asset baking. */
  showToolbar?: boolean;
  className?: string;
  height?: number | string;
  /** A slow turn on the axle while nothing else is moving it. The camera stays on the locked angle. */
  autoRotate?: boolean;
  /** Roll in along the ground once built, and turn with the page's scroll. */
  rolling?: boolean;
  ref?: Ref<TireViewerHandle>;
};

/* Where an entrance starts along the ground, in metres. Far side of the rig, so
   the tire comes towards the camera and seats exactly on the locked pose. */
const ENTRANCE_FROM_X = 1.5;
const ENTRANCE_MS = 1500;

/** Page pixels per radian of axle turn. Roughly a wheel's own circumference on screen. */
const SCROLL_PX_PER_RADIAN = 240;

/** Radians a second, for the idle turn: slow enough to read the sidewall. */
const IDLE_RATE = 0.22;

/** Mirrors patternMeta in @/lib/tire/tire-model.js. Duplicated because the
 *  label is needed for the accessible name before the model module loads. */
const PATTERN_LABEL: Record<TirePattern, string> = {
  winter: "winter",
  touring: "all-season touring",
  allterrain: "all-terrain",
};

type Live = StageContext & {
  stage: ThreeDStageElement;
  /** Shared PMREM probe: one per renderer, never disposed per pattern. */
  env: Texture;
  /** Geometric centre of the tire — the locked camera target. */
  centre: Vector3;
  buildTire: TireModelModule["buildTire"];
  object: Group | null;
  /** Rolling state. Rests at zero, which is the pose buildTire() returned. */
  roll: { angle: number; scroll: number; entranceAt: number | null };
};

/** Free a built tire. `keep` is the shared environment probe, which outlives
 *  every individual build. The tread is ~100k triangles per programme and the
 *  sidewall carries two 4096×1024 canvas maps — leaking one exhausts GPU
 *  memory after a few pattern switches. */
export function disposeObject3D(root: Object3D, keep: Texture | null): void {
  const materials = new Set<Material>();
  root.traverse((node) => {
    const mesh = node as Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of list) if (material) materials.add(material);
  });
  for (const material of materials) {
    for (const value of Object.values(material as unknown as Record<string, unknown>)) {
      const texture = value as Texture | null;
      if (texture && texture.isTexture && texture !== keep) texture.dispose();
    }
    material.dispose();
  }
}

/**
 * The canonical BandB tire: procedural 225/65R17 geometry on the locked
 * studio set, framed at the locked three-quarter angle.
 *
 * Nothing three.js-shaped is imported at module scope — the stage, the model
 * and three itself are pulled in inside the mount effect, so the server never
 * executes any of it and the placeholder holds the exact final box.
 */
export function TireViewer({
  pattern = "winter",
  interactive = true,
  showToolbar = false,
  className,
  height = 520,
  autoRotate = false,
  rolling = true,
  ref,
}: TireViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<Live | null>(null);
  const interactiveRef = useRef(interactive);
  const autoRotateRef = useRef(autoRotate);
  const toolbarRef = useRef(showToolbar);
  const rollingRef = useRef(rolling);
  const dragging = useRef(false);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  const applyHero = useCallback(() => {
    const live = liveRef.current;
    if (!live) return;
    applyHeroAngle(live.camera, live.controls, live.centre);
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let stage: ThreeDStageElement | null = null;
    let watchdog: number | undefined;
    let visibility: IntersectionObserver | undefined;
    let onScreen = true;

    const boot = async () => {
      // window, document, customElements and WebGL all live past this line.
      const [, model] = await Promise.all([
        import("@/lib/tire/three-d-stage.js"),
        import("@/lib/tire/tire-model.js"),
      ]);
      if (cancelled) return;

      stage = document.createElement("three-d-stage") as ThreeDStageElement;
      stage.style.width = "100%";
      stage.style.height = "100%";
      host.appendChild(stage);

      const ctx = await stage.ready;
      if (cancelled) return;

      // The sidewall lettering is drawn into a canvas in Archivo and JetBrains
      // Mono; building before the faces arrive bakes a fallback into the map.
      try {
        await document.fonts.ready;
      } catch {
        /* no Font Loading API — build with whatever is already resolved */
      }
      if (cancelled) return;

      const { THREE, renderer, scene, camera, controls } = ctx;
      const env = model.studioEnvironment(THREE, renderer);
      scene.environment = null; // materials carry the env map explicitly

      const still = prefersStillness();
      const governor = qualityGovernor(renderer);
      let last = performance.now();

      const loop = () => {
        /* Offscreen there is nothing to draw, and the phone's battery notices. */
        if (!onScreen) return;

        const now = performance.now();
        const dt = Math.min((now - last) / 1000, 0.1);
        last = now;

        const live = liveRef.current;
        const tire = live?.object;
        const axle = tire ? axleOf(tire) : null;
        if (live && tire && axle && !still) {
          const { roll } = live;
          if (rollingRef.current) {
            const y = window.scrollY;
            roll.angle -= (y - roll.scroll) / SCROLL_PX_PER_RADIAN;
            roll.scroll = y;
          }
          if (autoRotateRef.current && !dragging.current) roll.angle -= IDLE_RATE * dt;

          let x = 0;
          if (roll.entranceAt !== null) {
            const t = clamp01((now - roll.entranceAt) / ENTRANCE_MS);
            x = ENTRANCE_FROM_X * (1 - easeOutExpo(t));
            if (t >= 1) roll.entranceAt = null;
            host.style.opacity = String(clamp01(t * 6));
          }
          tire.position.x = x;
          axle.rotation.y = roll.angle + rollAngle(x);
        }

        controls.update();
        governor(dt);
        renderer.render(scene, camera);
      };
      renderer.setAnimationLoop(loop);

      visibility = new IntersectionObserver(([entry]) => {
        onScreen = entry?.isIntersecting ?? true;
      });
      visibility.observe(host);

      let seen = -1;
      watchdog = window.setInterval(() => {
        const frame = renderer.info.render.frame;
        // requestAnimationFrame is suspended while the canvas is offscreen and
        // does not always resume on its own, which leaves a blank canvas —
        // drive one frame directly rather than trusting it.
        if (frame === seen) {
          renderer.setAnimationLoop(loop);
          loop();
        }
        seen = renderer.info.render.frame;
      }, WATCHDOG_INTERVAL_MS);

      liveRef.current = {
        stage,
        THREE,
        renderer,
        scene,
        camera,
        controls,
        env,
        centre: new THREE.Vector3(),
        buildTire: model.buildTire,
        object: null,
        roll: { angle: 0, scroll: window.scrollY, entranceAt: null },
      };

      /* The page scrolls over the tire now, and a stage that takes the wheel to
         zoom would stop it dead halfway down. Dragging still turns it. On a
         phone, a vertical swipe is the page's and a sideways one is the tire's. */
      const orbit = controls as unknown as {
        enableZoom: boolean;
        enablePan: boolean;
        addEventListener: (type: string, listener: () => void) => void;
      };
      orbit.enableZoom = false;
      orbit.enablePan = false;
      orbit.addEventListener("start", () => {
        dragging.current = true;
      });
      orbit.addEventListener("end", () => {
        dragging.current = false;
      });

      stage.setInteractive(interactiveRef.current);
      if (interactiveRef.current) renderer.domElement.style.touchAction = "pan-y";
      stage.setToolbarVisible(toolbarRef.current);
      setStatus("ready");
    };

    boot().catch((err) => {
      if (cancelled) return;
      console.error("TireViewer: the 3D stage failed to start", err);
      setStatus("error");
    });

    return () => {
      cancelled = true;
      if (watchdog !== undefined) window.clearInterval(watchdog);
      visibility?.disconnect();
      const live = liveRef.current;
      if (live) {
        if (live.object) disposeObject3D(live.object, live.env);
        live.env.dispose();
        liveRef.current = null;
      }
      if (stage) {
        stage.dispose();
        stage.remove();
      }
      setStatus("loading");
    };
  }, []);

  useEffect(() => {
    if (status !== "ready") return;
    const live = liveRef.current;
    if (!live) return;
    const { THREE, stage, env, centre } = live;
    const previous = live.object;

    stage.setAttribute("name", `bandb_225-65R17_${pattern}`);
    const tire = live.buildTire(THREE, { pattern, envMap: env });
    stage.setObject(tire);
    new THREE.Box3().setFromObject(tire).getCenter(centre);
    live.object = tire;
    applyHero();

    /* Only the first arrival rolls in. Switching tread programme on a settled
       stage is a swap, not an entrance. */
    if (rollingRef.current && !previous && !prefersStillness()) {
      live.roll.entranceAt = performance.now();
      if (hostRef.current) hostRef.current.style.opacity = "0";
    }

    // Build and swap before freeing: the outgoing object stays renderable
    // until the new one is in the scene.
    if (previous) disposeObject3D(previous, env);
  }, [pattern, status, applyHero]);

  useEffect(() => {
    interactiveRef.current = interactive;
    liveRef.current?.stage.setInteractive(interactive);
  }, [interactive]);

  useEffect(() => {
    autoRotateRef.current = autoRotate;
  }, [autoRotate]);

  useEffect(() => {
    rollingRef.current = rolling;
  }, [rolling]);

  useEffect(() => {
    toolbarRef.current = showToolbar;
    liveRef.current?.stage.setToolbarVisible(showToolbar);
  }, [showToolbar]);

  useImperativeHandle(
    ref,
    (): TireViewerHandle => ({
      heroAngle: applyHero,
      exportObj: async () => {
        await liveRef.current?.stage.exportObj();
      },
      exportGlb: async () => {
        await liveRef.current?.stage.exportGlb();
      },
      snapshot: () => liveRef.current?.stage.snapshot() ?? null,
    }),
    [applyHero],
  );

  return (
    <div
      className={`relative w-full overflow-hidden bg-void${className ? ` ${className}` : ""}`}
      style={{ height: typeof height === "number" ? `${height}px` : height }}
      role="img"
      aria-label={`225/65R17 tire, ${PATTERN_LABEL[pattern]} tread programme, three-quarter view`}
    >
      <div ref={hostRef} className="absolute inset-0" aria-hidden="true" />
      {status !== "ready" && (
        // Opaque Void cover, exactly the size of the finished stage: the canvas
        // fades in behind it with no layout shift.
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-void">
          <span className="font-mono text-mono-label text-steel uppercase">
            {status === "error" ? "Tire view unavailable" : "Building geometry…"}
          </span>
        </div>
      )}
    </div>
  );
}

export default TireViewer;
