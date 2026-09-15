/**
 * <three-d-stage> — the Fahrenheit studio set as a custom element.
 *
 * The stage owns the whole scene: WebGL renderer, the locked lighting rig with
 * its ground shadow, orbit controls (drag to orbit, wheel to zoom, right-drag to
 * pan), a camera auto-framed to the object's bounds, resize handling, and a
 * toolbar that exports the current object as OBJ + MTL or GLB. FBX cannot be
 * exported in the browser; GLB is the interchange format every modern 3D tool
 * imports.
 *
 * The light colours, intensities and positions below are locked — see
 * designPrototype/README.md, "Do not change". They are mirrored as named
 * constants in ./camera.ts, which is what the rest of the app imports; this file
 * keeps them as literals so it stays plain browser JavaScript with no build
 * step. Change one, change the other.
 *
 * Ported from designPrototype/three-d-stage.js; ./README.md lists every
 * difference. Browser only — importing this module registers a custom element
 * and the element itself creates a WebGL context.
 *
 * Usage:
 *   await import('@/lib/tire/three-d-stage.js');   // registers the element
 *   const stage = document.createElement('three-d-stage');
 *   host.appendChild(stage);
 *   const { THREE, renderer, scene, camera, controls } = await stage.ready;
 *   stage.setObject(model);   // named meshes -> named o / usemtl on export
 *   stage.dispose();          // on teardown; the element does not come back
 *
 * Attributes (initial state only; use the setters for live changes):
 *   name        — export file basename (default "model")
 *   background  — CSS colour behind the scene (default transparent, so the host
 *                 element's own Void background shows through)
 *   autorotate  — slow turntable until the user interacts
 *   toolbar     — show the OBJ / GLB export buttons
 *   static      — orbit controls off, pointer events off, hint hidden
 *
 * Model in real-world metres, y-up — exports inherit the scene's units and
 * orientation. The stage fills its own box; size it with ordinary CSS.
 */

export const TAG = "three-d-stage";

/* Shadow DOM cannot see the Tailwind theme, so the brand values are written out
   here. They are the tokens from globals.css, not new ones. */
const stylesheet = `
  :host {
    position: relative;
    display: block;
    width: 100%;
    height: 100%;
    background: var(--stage-bg, transparent);
    overflow: hidden;
  }
  canvas { display: block; outline: none; }
  .toolbar {
    position: absolute;
    right: 16px;
    bottom: 16px;
    display: flex;
    gap: 8px;
  }
  .toolbar[hidden] { display: none; }
  /* The ring lives on the wrapper because clip-path on the button would crop
     an outline drawn outside its box. */
  .toolbar .wrap { display: inline-flex; }
  .toolbar .wrap:has(button:focus-visible) {
    outline: 2px solid #FF5B04;
    outline-offset: 2px;
  }
  .toolbar button {
    appearance: none;
    border: 1px solid #2A323B;
    background: #14181D;
    color: #8A99A8;
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 12px;
    font-weight: 500;
    letter-spacing: 0.08em;
    line-height: 1;
    text-transform: uppercase;
    padding: 9px 14px;
    cursor: pointer;
    clip-path: polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px));
  }
  .toolbar button:hover { color: #E8EDF2; border-color: #8A99A8; }
  .toolbar button:active { background: #1B2027; }
  .toolbar button[disabled] { color: #5A6570; border-color: #1B2027; pointer-events: none; }
  .toolbar button:focus-visible { outline: none; }
  .note {
    position: absolute;
    left: 16px;
    bottom: 16px;
    max-width: 60%;
    font: 500 11px/14px "JetBrains Mono", ui-monospace, monospace;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: #8A99A8;
    user-select: none;
    pointer-events: none;
  }
  .note[hidden] { display: none; }
  .err {
    position: absolute;
    inset: 0;
    display: none;
    align-items: center;
    justify-content: center;
    padding: 24px;
    font: 500 11px/18px "JetBrains Mono", ui-monospace, monospace;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: #8A99A8;
    text-align: center;
    white-space: pre-line;
  }
`;

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export class ThreeDStage extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = stylesheet;
    root.appendChild(style);
    this._err = document.createElement("div");
    this._err.className = "err";
    root.appendChild(this._err);
    this._note = document.createElement("div");
    this._note.className = "note";
    this._note.textContent = "Drag to orbit · scroll to zoom · right-drag to pan";
    root.appendChild(this._note);
    this._toolbar = document.createElement("div");
    this._toolbar.className = "toolbar";
    this._objBtn = this._toolbarButton("Download OBJ + MTL", () => this.exportObj());
    this._glbBtn = this._toolbarButton("Download GLB", () => this.exportGlb());
    root.appendChild(this._toolbar);
    this._setButtonsEnabled(false);
    this._disposed = false;
    /** Resolves with { THREE, renderer, scene, camera, controls } once the
     *  scene is live — build the model in `await stage.ready` so nothing races
     *  the library load. Rejects if three.js fails to load, or if the element
     *  was disposed before the boot finished. */
    this.ready = new Promise((resolve, reject) => {
      this._readyResolve = resolve;
      this._readyReject = reject;
    });
  }

  _toolbarButton(label, onClick) {
    const wrap = document.createElement("span");
    wrap.className = "wrap";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", onClick);
    wrap.appendChild(button);
    this._toolbar.appendChild(wrap);
    return button;
  }

  connectedCallback() {
    if (this._disposed) return;
    if (this._booted) {
      // Re-attached after a removal — resume what disconnected stopped.
      if (this._renderer) {
        this._renderer.setAnimationLoop(this._loop);
        if (this._ro) this._ro.observe(this);
      }
      return;
    }
    this._booted = true;
    this._toolbar.hidden = !this.hasAttribute("toolbar");
    this._note.hidden = this.hasAttribute("static");
    this._boot().catch((err) => {
      this._err.style.display = "flex";
      this._err.textContent =
        "three.js failed to load.\n\n" + String(err && err.message ? err.message : err);
      this._readyReject(err);
    });
  }

  async _boot() {
    const bg = this.getAttribute("background");
    if (bg) this.style.setProperty("--stage-bg", bg);
    // No import map inside the bundler: the prototype's "three/addons/…"
    // specifiers only resolve in a page that declares one.
    const [THREE, controlsMod] = await Promise.all([
      import("three"),
      import("three/examples/jsm/controls/OrbitControls.js"),
    ]);
    this._THREE = THREE;
    // preserveDrawingBuffer keeps the last frame readable after compositing
    // (toDataURL / drawImage) — it is what lets snapshot() capture the scene
    // instead of a blank canvas.
    const renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.15;
    this._renderer = renderer;
    this.shadowRoot.insertBefore(renderer.domElement, this._err);

    const scene = new THREE.Scene();
    this._scene = scene;

    const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 500);
    camera.position.set(3, 2.2, 4);
    this._camera = camera;

    const controls = new controlsMod.OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    this._controls = controls;

    // Fahrenheit studio set — identical across every asset in the kit:
    // one strong warm key from upper-left, a cool rim from behind-right
    // to cut the subject off the near-black ground, minimal ambient.
    // LOCKED. Mirrored by STUDIO_LIGHTS in ./camera.ts.
    scene.add(new THREE.HemisphereLight(0x30404e, 0x0c0f12, 0.3));
    const key = new THREE.DirectionalLight(0xfff1e0, 2.7);
    key.position.set(-4.2, 9.2, 3.2);
    key.castShadow = true;
    key.shadow.mapSize.set(4096, 4096);
    key.shadow.bias = -0.0002;
    key.shadow.radius = 6;
    this._key = key;
    scene.add(key);
    const rim = new THREE.DirectionalLight(0xa9d4ff, 4.4);
    rim.position.set(6.0, 1.5, -5.2);
    scene.add(rim);
    const under = new THREE.DirectionalLight(0x1d2630, 0.6);
    under.position.set(1, -4, 2);
    scene.add(under);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(200, 200),
      new THREE.ShadowMaterial({ opacity: 0.34 }),
    );
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    this._ground = ground;
    scene.add(ground);

    controls.autoRotate = this.hasAttribute("autorotate");
    controls.autoRotateSpeed = 1.2;
    controls.addEventListener("start", () => {
      controls.autoRotate = false;
    });
    if (this.hasAttribute("static")) this.setInteractive(false);

    const fit = () => {
      const w = this.clientWidth || 1;
      const h = this.clientHeight || 1;
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    };
    fit();
    this._ro = new ResizeObserver(fit);
    this._loop = () => {
      controls.update();
      renderer.render(scene, camera);
    };

    // Disposed while three.js was still loading (a React effect that unmounted
    // before the import settled) — hand back the context rather than leaking it.
    if (this._disposed) {
      this._teardown();
      this._readyReject(new Error("three-d-stage: disposed before boot completed"));
      return;
    }
    // Detached while three.js was fetching? Stay idle — the connectedCallback
    // resume starts the loop and observer on reattach.
    if (this.isConnected) {
      this._ro.observe(this);
      renderer.setAnimationLoop(this._loop);
    }

    this._readyResolve({ THREE, renderer, scene, camera, controls });
  }

  disconnectedCallback() {
    // Stop rendering and observing while detached; connectedCallback resumes
    // both. (The renderer itself is kept — a move within the document must not
    // rebuild the scene. dispose() is the one-way teardown.)
    if (this._renderer) this._renderer.setAnimationLoop(null);
    if (this._ro) this._ro.disconnect();
  }

  /** Show (and own) the object. Replaces any previous object, enables shadows
   *  on every mesh, rests it on the ground plane, and frames the camera to its
   *  bounds. Disposing the replaced object is the caller's job — the tread is
   *  ~100k triangles and carries two 4096×1024 canvas textures. */
  setObject(object) {
    const THREE = this._THREE;
    if (!THREE) throw new Error("three-d-stage: not ready — await stage.ready first");
    if (this._object) this._scene.remove(this._object);
    this._object = object;
    object.traverse((o) => {
      if (o.isMesh) {
        o.castShadow = true;
        o.receiveShadow = true;
      }
    });
    const box = new THREE.Box3().setFromObject(object);
    if (!box.isEmpty()) {
      // Rest the object on the ground without moving its origin.
      this._ground.position.y = box.min.y;
      const sphere = box.getBoundingSphere(new THREE.Sphere());
      const dist = (sphere.radius / Math.tan((this._camera.fov * Math.PI) / 360)) * 1.35;
      const dir = new THREE.Vector3(1, 0.55, 1.25).normalize();
      this._camera.position.copy(sphere.center).add(dir.multiplyScalar(dist));
      this._camera.near = Math.max(dist / 100, 0.01);
      this._camera.far = dist * 100;
      this._camera.updateProjectionMatrix();
      this._controls.target.copy(sphere.center);
      this._controls.update();
      const span = sphere.radius * 3;
      this._key.shadow.camera.left = -span;
      this._key.shadow.camera.right = span;
      this._key.shadow.camera.top = span;
      this._key.shadow.camera.bottom = -span;
      this._key.shadow.camera.updateProjectionMatrix();
    }
    this._scene.add(object);
    this._setButtonsEnabled(true);
  }

  /** Orbit / zoom / pan on or off. Off also releases the pointer so the page
   *  scrolls normally over the canvas. */
  setInteractive(on) {
    const live = !!on;
    if (this._controls) this._controls.enabled = live;
    if (this._note) this._note.hidden = !live;
    const canvas = this._renderer && this._renderer.domElement;
    if (canvas) {
      canvas.style.pointerEvents = live ? "auto" : "none";
      // OrbitControls sets touch-action:none when it attaches; restore it
      // rather than clearing, or touch orbiting stops working on re-enable.
      canvas.style.touchAction = live ? "none" : "auto";
    }
  }

  setAutoRotate(on) {
    if (this._controls) this._controls.autoRotate = !!on;
  }

  setToolbarVisible(on) {
    this._toolbar.hidden = !on;
  }

  /** PNG data URL of the current frame. WebGL canvases do not survive
   *  DOM-cloning capture, so a still has to be baked out of the buffer. */
  snapshot() {
    if (!this._renderer || !this._scene || !this._camera) return null;
    this._renderer.render(this._scene, this._camera);
    return this._renderer.domElement.toDataURL("image/png");
  }

  /** One-way teardown: releases the WebGL context, the ground plane and the
   *  resize observer. The object passed to setObject is not disposed — its
   *  owner disposes it. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._teardown();
  }

  _teardown() {
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
    if (this._renderer) {
      this._renderer.setAnimationLoop(null);
      if (this._controls) this._controls.dispose();
      const canvas = this._renderer.domElement;
      this._renderer.dispose();
      if (typeof this._renderer.forceContextLoss === "function") {
        this._renderer.forceContextLoss();
      }
      if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
      this._renderer = null;
      this._controls = null;
    }
    if (this._ground) {
      this._ground.geometry.dispose();
      this._ground.material.dispose();
      this._ground = null;
    }
    if (this._scene) {
      this._scene.clear();
      this._scene = null;
    }
    this._object = null;
    this._setButtonsEnabled(false);
  }

  get _basename() {
    return (this.getAttribute("name") || "model").replace(/[^\w.-]+/g, "_");
  }

  _setButtonsEnabled(on) {
    this._objBtn.disabled = !on;
    this._glbBtn.disabled = !on;
  }

  /** Every mesh and material needs a unique name for o/usemtl lines —
   *  fill in stable fallbacks, and return the unique material list. */
  _nameParts() {
    const mats = [];
    const seen = new Set();
    let meshI = 0;
    let matI = 0;
    this._object.traverse((o) => {
      if (!o.isMesh) return;
      if (!o.name) o.name = "part_" + meshI;
      meshI += 1;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) {
        if (!m || mats.includes(m)) continue;
        if (!m.name) {
          m.name = "mat_" + matI;
          matI += 1;
        }
        while (seen.has(m.name)) {
          m.name = m.name + "_" + matI;
          matI += 1;
        }
        seen.add(m.name);
        mats.push(m);
      }
    });
    return mats;
  }

  async exportObj() {
    if (!this._object) return;
    const mod = await import("three/examples/jsm/exporters/OBJExporter.js");
    const mats = this._nameParts();
    const base = this._basename;
    const obj = "mtllib " + base + ".mtl\n" + new mod.OBJExporter().parse(this._object);
    let mtl = "# Exported by three-d-stage\n";
    for (const m of mats) {
      const c = m.color || { r: 0.8, g: 0.8, b: 0.8 };
      const rough = typeof m.roughness === "number" ? m.roughness : 0.5;
      const opacity = typeof m.opacity === "number" ? m.opacity : 1;
      mtl += "newmtl " + m.name + "\n";
      mtl += "Kd " + c.r.toFixed(4) + " " + c.g.toFixed(4) + " " + c.b.toFixed(4) + "\n";
      mtl += "Ks 0.2000 0.2000 0.2000\n";
      mtl += "Ns " + Math.round((1 - rough) * 200) + "\n";
      mtl += "d " + opacity.toFixed(4) + "\n\n";
    }
    download(new Blob([obj], { type: "text/plain" }), base + ".obj");
    download(new Blob([mtl], { type: "text/plain" }), base + ".mtl");
  }

  async exportGlb() {
    if (!this._object) return;
    const mod = await import("three/examples/jsm/exporters/GLTFExporter.js");
    this._nameParts();
    const base = this._basename;
    const buf = await new mod.GLTFExporter().parseAsync(this._object, { binary: true });
    download(new Blob([buf], { type: "model/gltf-binary" }), base + ".glb");
  }
}

/** Idempotent: React re-invokes effects in development, and a custom element
 *  name can only be claimed once per document. */
export function defineThreeDStage() {
  if (typeof window === "undefined") return;
  if (!customElements.get(TAG)) customElements.define(TAG, ThreeDStage);
}

defineThreeDStage();
