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

export type { TirePattern };

type ThreeModule = typeof import("three");
type TireModelModule = typeof import("@/lib/tire/tire-model.js");

type StageContext = {
  THREE: ThreeModule;
  renderer: WebGLRenderer;
  scene: Scene;
  camera: PerspectiveCamera;
  controls: OrbitControlsLike;
};

/** The custom element defined by @/lib/tire/three-d-stage.js. */
interface ThreeDStageElement extends HTMLElement {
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
  autoRotate?: boolean;
  ref?: Ref<TireViewerHandle>;
};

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
};

/** Free a built tire. `keep` is the shared environment probe, which outlives
 *  every individual build. The tread is ~100k triangles per programme and the
 *  sidewall carries two 4096×1024 canvas maps — leaking one exhausts GPU
 *  memory after a few pattern switches. */
function disposeObject3D(root: Object3D, keep: Texture | null): void {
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
 * The canonical Fahrenheit tire: procedural 225/65R17 geometry on the locked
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
  ref,
}: TireViewerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const liveRef = useRef<Live | null>(null);
  const interactiveRef = useRef(interactive);
  const autoRotateRef = useRef(autoRotate);
  const toolbarRef = useRef(showToolbar);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");

  const applyHero = useCallback(() => {
    const live = liveRef.current;
    if (!live) return;
    applyHeroAngle(live.camera, live.controls, live.centre);
    // applyHeroAngle stops the turntable — that is the locked snap-back
    // behaviour of the "Hero angle" control. Re-arm it for an auto-rotate view.
    if (autoRotateRef.current) live.controls.autoRotate = true;
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    let stage: ThreeDStageElement | null = null;
    let watchdog: number | undefined;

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

      const loop = () => {
        controls.update();
        renderer.render(scene, camera);
      };
      renderer.setAnimationLoop(loop);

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
      };

      stage.setInteractive(interactiveRef.current);
      stage.setAutoRotate(autoRotateRef.current);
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

    stage.setAttribute("name", `fahrenheit_225-65R17_${pattern}`);
    const tire = live.buildTire(THREE, { pattern, envMap: env });
    stage.setObject(tire);
    new THREE.Box3().setFromObject(tire).getCenter(centre);
    live.object = tire;
    applyHero();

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
    liveRef.current?.stage.setAutoRotate(autoRotate);
  }, [autoRotate]);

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
