/* <bandb-logo> — the BandB mark as a solid object you can handle.

   The two letters are machined plates, 16 units thick, with the Torch diamond
   between them on the spin axis. Drag the mark and it turns like a wheel on a
   balancer; flick it and it coasts, slows and settles. Because the mark looks
   the same every half turn (each B, seen from behind, is the other), it always
   comes to rest on the logo. Tap it and it does one half turn: the swap. Tap the
   diamond and it turns a quarter, like a nut being nipped up. Hover and it leans
   toward the pointer, and the light moves across it.

   Lit by the brand's studio set: the same warm key, cool rim and ambient as
   every tire render, so the logo and the tire look shot on one set.

   No dependencies and no build step: drop this file and mark.js next to it on
   any website.

     <script type="module" src="/bandb/bandb-logo.js"></script>
     <bandb-logo variant="mark" behavior="play" style="height:240px"></bandb-logo>

   Attributes
     variant    mark (default) | horizontal | primary | stacked
     behavior   play (default): drag, flick, tap, keyboard, hover lean
                hover: one half turn when the pointer arrives, and the lean.
                       For a logo inside a link, where a tap must navigate.
                none:  the static logo
     intro      one half turn when the logo first comes into view
     label      accessible name (default "BandB")

   Colour: the letters take the element's CSS `color`; the diamond is
   --bandb-torch (then --color-torch, then #FF5B04). Light or dark ink is
   detected and shaded to suit.

   Without JavaScript, and for anyone who asks for reduced motion, it is the
   plain SVG logo. Nothing moves unless the reader moves it, except `intro`. */

import { MARK, MARK_HEIGHT, COLORS, lockup, svgMarkup } from "./mark.js";

/* ------------------------------------------------------------- the object */

const DEPTH = 16; // plate thickness, in mark units
const CAMERA = 400; // camera distance from the spin axis, in mark units: close enough for natural perspective, far enough that the logo at rest stays flat
const CX = MARK.centerX;
const CY = MARK_HEIGHT / 2;

/* The studio set, in object space (x right, y up, z toward the viewer). Same
   directions as the locked rig in src/lib/tire/camera.ts. */
const norm = ([x, y, z]) => {
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
};
const KEY = norm([-4.2, 9.2, 3.2]);
const RIM = norm([6.0, 1.5, -5.2]);
const HALF = norm([KEY[0], KEY[1], KEY[2] + 1]); // half-vector for a glint, viewer straight ahead
const AMBIENT = 0.5;
const KEY_GAIN = 1.65;
const RIM_GAIN = 0.55;
const REST = AMBIENT + KEY_GAIN * KEY[2]; // a face square to the camera at rest

/** Points from the mark's y-down drawing space into object space. */
const toObject = (ring) => ring.map(([x, y]) => [x - CX, CY - y]);

function signedArea(ring) {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    a += x1 * y2 - x2 * y1;
  }
  return a / 2;
}

/** A prism: two caps and a wall for every edge of every ring, outward normals precomputed. */
function solid(outline, holes, kind) {
  const rings = [toObject(outline), ...holes.map(toObject)];
  const walls = [];
  rings.forEach((ring, r) => {
    // Outer ring counter-clockwise, holes clockwise: then (dy, -dx) always points out of the material.
    const flip = (signedArea(ring) > 0) !== (r === 0);
    const pts = flip ? [...ring].reverse() : ring;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      walls.push({ a, b, n: [(b[1] - a[1]) / len, -(b[0] - a[0]) / len, 0] });
    }
  });
  let cx = 0;
  for (const [x] of rings[0]) cx += x;
  return { rings, walls, kind, center: [cx / rings[0].length, 0, 0] };
}

const SOLIDS = [
  ...MARK.letters.map((l) => solid(l.outline, l.holes, "metal")),
  solid(MARK.diamond, [], "torch"),
];

/* ---------------------------------------------------------------- colour */

function parseColor(value) {
  const m = /rgba?\(([^)]+)\)/.exec(value || "");
  if (m) return m[1].split(/[ ,/]+/).filter(Boolean).slice(0, 3).map(Number);
  const hex = /^#([0-9a-f]{6})$/i.exec((value || "").trim());
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16));
  return null;
}
const hexRgb = (hex) => parseColor(hex);
const mix = (a, b, t) => {
  const k = Math.min(1, Math.max(0, t));
  return `rgb(${Math.round(a[0] + (b[0] - a[0]) * k)},${Math.round(a[1] + (b[1] - a[1]) * k)},${Math.round(a[2] + (b[2] - a[2]) * k)})`;
};
const luminance = ([r, g, b]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

/* ------------------------------------------------------------------ maths */

function rotate([x, y, z], cy, sy, cx, sx) {
  // Spin about the vertical axis, then lean about the horizontal one.
  const x1 = x * cy + z * sy;
  const z1 = -x * sy + z * cy;
  return [x1, y * cx - z1 * sx, y * sx + z1 * cx];
}

function rotateZ([x, y, z], c, s) {
  return [x * c - y * s, x * s + y * c, z];
}

const TAU = Math.PI * 2;
const HALF_TURN = Math.PI;

/* ---------------------------------------------------------------- element */

const Base = typeof HTMLElement === "undefined" ? class {} : HTMLElement;

export class BandBLogo extends Base {
  static get observedAttributes() {
    return ["variant", "behavior", "label"];
  }

  constructor() {
    super();
    // Spin (about the vertical axis), lean (both axes) and the diamond's own turn.
    this._spin = { x: 0, v: 0, target: 0, mode: "rest" };
    this._lean = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 };
    this._nut = { x: 0, v: 0, target: 0 };
    this._frame = 0;
    this._last = 0;
    this._drag = null;
    this._onFrame = this._onFrame.bind(this);
  }

  connectedCallback() {
    this._connected = true;
    this.style.display ||= "inline-block";
    this.style.position ||= "relative";
    this.style.lineHeight = "0";
    this._motion = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
    this._onMotionChange = () => this._setup();
    this._motion?.addEventListener?.("change", this._onMotionChange);
    this._setup();
  }

  disconnectedCallback() {
    this._connected = false;
    this._teardown();
    this._motion?.removeEventListener?.("change", this._onMotionChange);
  }

  attributeChangedCallback() {
    if (this._connected) this._setup();
  }

  /* -------------------------------------------------------------- public */

  /** One half turn. `direction` 1 turns the front to the right, -1 to the left. */
  swap(direction = 1) {
    if (!this._canvas) return;
    const s = this._spin;
    const base = s.mode === "spring" ? s.target : Math.round(s.x / HALF_TURN) * HALF_TURN;
    s.target = base + HALF_TURN * Math.sign(direction || 1);
    s.mode = "spring";
    this._wake();
  }

  /** Throws the mark with an angular velocity in turns per second. */
  spin(turnsPerSecond = 1.5) {
    if (!this._canvas) return;
    this._spin.v = turnsPerSecond * TAU;
    this._spin.mode = "coast";
    this._wake();
  }

  /** Back to the logo, square to the viewer. */
  reset() {
    const s = this._spin;
    s.target = Math.round(s.x / HALF_TURN) * HALF_TURN;
    s.mode = "spring";
    this._lean.tx = this._lean.ty = 0;
    this._wake();
  }

  /* --------------------------------------------------------------- setup */

  _setup() {
    this._teardown();
    const variant = this.getAttribute("variant") || "mark";
    const label = this.getAttribute("label") ?? "BandB";
    const behavior = this.getAttribute("behavior") || "play";

    // The static logo: rendered by the server where there is one, otherwise here.
    let svg = this.querySelector(":scope > svg");
    if (!svg) {
      const key = variant === "mark" ? "icon" : variant;
      this.insertAdjacentHTML("afterbegin", svgMarkup(key, { title: label, tokens: true }));
      svg = this.querySelector(":scope > svg");
    }
    /* Sizing. An SVG that brings its own width and height (the server-rendered
       one) keeps them. One without fills the element's height, so a height set
       on <bandb-logo> in CSS sizes the logo; with none, it is 96px tall. */
    const fill = !svg.hasAttribute("height") || this.style.height;
    if (!svg.hasAttribute("height")) svg.setAttribute("height", "96");
    svg.style.display = "block";
    if (this.style.width && !this.style.height) Object.assign(svg.style, { width: "100%", height: "auto" });
    else if (fill) Object.assign(svg.style, { height: "100%", width: "auto" });
    this._svg = svg;
    this._layout = lockup(variant === "mark" ? "icon" : variant);

    const reduced = this._motion?.matches;
    if (behavior === "none" || reduced || !this.ownerDocument?.createElement("canvas").getContext) {
      this.removeAttribute("tabindex");
      return;
    }

    const canvas = this.ownerDocument.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true");
    canvas.style.cssText = "position:absolute;pointer-events:none;";
    this.append(canvas);
    this._canvas = canvas;
    this._ctx = canvas.getContext("2d");
    this._behavior = behavior;

    // The static mark is replaced by the solid one; the wordmark stays as drawn.
    this._hidden = [...svg.querySelectorAll('[data-part="letters"],[data-part="diamond"]')];
    if (this._hidden.length === 0) {
      // A server-rendered SVG without part markers: tag the mark's paths by their role.
      this._hidden = [...svg.querySelectorAll("path")].slice(0, 2);
    }
    for (const el of this._hidden) el.style.visibility = "hidden";

    this._resize = new ResizeObserver(() => this._measure());
    this._resize.observe(this);
    this._measure();

    const on = (type, fn, opts) => {
      this.addEventListener(type, fn, opts);
      this._listeners.push([type, fn, opts]);
    };
    this._listeners = [];
    on("pointermove", (e) => this._onPointerMove(e));
    on("pointerleave", () => this._onPointerLeave());
    if (behavior === "play") {
      if (!this.hasAttribute("tabindex")) this.setAttribute("tabindex", "0");
      this.setAttribute("role", "button");
      this.setAttribute("aria-label", `${label}. Drag to spin, press to turn it over.`);
      // The button carries the name now; the picture inside it would only repeat it.
      if (!svg.hasAttribute("aria-hidden")) {
        svg.setAttribute("aria-hidden", "true");
        this._unhide = svg;
      }
      this.style.touchAction = "pan-y";
      this.style.cursor = "grab";
      this.style.userSelect = "none";
      on("pointerdown", (e) => this._onPointerDown(e));
      on("pointerup", (e) => this._onPointerUp(e));
      on("pointercancel", (e) => this._onPointerUp(e, true));
      on("keydown", (e) => this._onKey(e));
    } else {
      on("pointerenter", (e) => this._onPointerEnter(e));
    }

    if (this.hasAttribute("intro")) {
      this._io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          this._io.disconnect();
          this._spin.x = -HALF_TURN;
          this._spin.target = 0;
          this._spin.mode = "spring";
          this._wake();
        }
      });
      this._io.observe(this);
    }
  }

  _teardown() {
    cancelAnimationFrame(this._frame);
    this._frame = 0;
    this._resize?.disconnect();
    this._io?.disconnect();
    for (const [type, fn, opts] of this._listeners || []) this.removeEventListener(type, fn, opts);
    this._listeners = [];
    this._canvas?.remove();
    this._canvas = null;
    for (const el of this._hidden || []) el.style.visibility = "";
    this._hidden = [];
    if (this.getAttribute("role") === "button") {
      this.removeAttribute("role");
      this.removeAttribute("aria-label");
    }
    this._unhide?.removeAttribute("aria-hidden");
    this._unhide = null;
    this.style.cursor = "";
  }

  /** Sizes the canvas over the mark, with room around it for the object to turn into. */
  _measure() {
    const svg = this._svg;
    const box = svg.getBoundingClientRect();
    const host = this.getBoundingClientRect();
    const [vx, vy, , vh] = this._layout.viewBox;
    const [mx, my, mw, mh] = this._layout.markBox;
    const scale = box.height / vh;
    if (!scale) return;
    this._scale = (mh / MARK_HEIGHT) * scale; // px per mark unit
    // Turning, the near letter comes toward the camera and grows about a tenth; the far edges never pass the mark's own width.
    const pad = Math.ceil(this._scale * 18);
    const left = box.left - host.left + (mx - vx) * scale - pad;
    const top = box.top - host.top + (my - vy) * scale - pad;
    const width = mw * scale + pad * 2;
    const height = mh * scale + pad * 2;
    const dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
    const c = this._canvas;
    c.style.left = `${left}px`;
    c.style.top = `${top}px`;
    c.style.width = `${width}px`;
    c.style.height = `${height}px`;
    c.width = Math.round(width * dpr);
    c.height = Math.round(height * dpr);
    this._dpr = dpr;
    this._origin = [width / 2, height / 2];
    this._markPx = [mw * scale, mh * scale];
    this._readColors();
    this._draw();
  }

  _readColors() {
    const style = getComputedStyle(this);
    const ink = parseColor(style.color) || hexRgb(COLORS.chrome);
    const torch =
      parseColor(style.getPropertyValue("--bandb-torch")) ||
      parseColor(style.getPropertyValue("--color-torch")) ||
      hexRgb(COLORS.torch);
    const voidC = hexRgb(COLORS.void);
    const edge = hexRgb("#2A323B");
    const steel = hexRgb(COLORS.steel);
    const darkInk = luminance(ink) < 0.35;
    const torchDark = hexRgb("#D94A00");
    this._colors = darkInk
      ? {
          face: (i) => mix(ink, edge, (i - 1) * 2.2), // a dark plate only lightens where light catches it
          wall: (i) => mix(ink, steel, i * 0.55),
          torch: (i) => mix(torchDark, torch, 0.35 + i * 0.65),
          torchWall: (i) => mix(voidC, torchDark, 0.4 + i * 0.6),
        }
      : {
          face: (i) => mix(steel, ink, 0.25 + i * 0.75),
          wall: (i) => mix(edge, steel, i * 0.9),
          torch: (i) => mix(torchDark, torch, 0.35 + i * 0.65),
          torchWall: (i) => mix(voidC, torchDark, 0.35 + i * 0.65),
        };
  }

  /* -------------------------------------------------------------- input */

  _local(e) {
    const r = this._canvas.getBoundingClientRect();
    // Normalised to the mark: -1..1 across its width and height.
    return [
      (e.clientX - r.left - r.width / 2) / (this._markPx[0] / 2),
      (e.clientY - r.top - r.height / 2) / (this._markPx[1] / 2),
    ];
  }

  _onPointerMove(e) {
    if (e.pointerType === "touch" && !this._drag) return;
    const [nx, ny] = this._local(e);
    const l = this._lean;
    const strength = this._drag ? 0.5 : 1;
    l.ty = Math.max(-1, Math.min(1, nx)) * 0.32 * strength;
    l.tx = Math.max(-1, Math.min(1, ny)) * 0.24 * strength;
    const d = this._drag;
    if (d) {
      const now = performance.now();
      const dx = e.clientX - d.x0;
      if (Math.abs(dx) > 3 || Math.abs(e.clientY - d.y0) > 3) d.moved = true;
      const angle = d.angle0 + (dx / this._markPx[0]) * HALF_TURN * 1.15;
      const dt = Math.max(1, now - d.t) / 1000;
      // Smoothed angular velocity, so a flick reads the last few frames rather than one.
      d.v = d.v * 0.6 + ((angle - this._spin.x) / dt) * 0.4;
      d.t = now;
      this._spin.x = angle;
    }
    this._wake();
  }

  _onPointerLeave() {
    if (this._drag) return;
    this._lean.tx = this._lean.ty = 0;
    this._wake();
  }

  _onPointerEnter(e) {
    if (e.pointerType === "touch") return;
    if (this._spin.mode !== "rest") return;
    const [nx] = this._local(e);
    this.swap(nx < 0 ? 1 : -1); // arrive from the left and it turns away to the right
  }

  _onPointerDown(e) {
    if (e.button !== 0) return;
    const [nx, ny] = this._local(e);
    // Pressed on the diamond? Measured at rest, which is where a deliberate press happens.
    const dx = (nx * this._markPx[0]) / 2 / this._scale;
    const dy = (ny * this._markPx[1]) / 2 / this._scale + (CY - MARK.waistY);
    const onNut = Math.abs(dx) + Math.abs(dy) < 17;
    this._drag = { x0: e.clientX, y0: e.clientY, angle0: this._spin.x, t: performance.now(), v: 0, moved: false, onNut, start: performance.now() };
    this._spin.mode = "held";
    this.setPointerCapture?.(e.pointerId);
    this.style.cursor = "grabbing";
    this._wake();
  }

  _onPointerUp(e, cancelled = false) {
    const d = this._drag;
    if (!d) return;
    this._drag = null;
    this.style.cursor = "grab";
    this.releasePointerCapture?.(e.pointerId);
    const s = this._spin;
    if (!cancelled && !d.moved && performance.now() - d.start < 450) {
      s.mode = "rest";
      if (d.onNut) {
        this._nut.target += Math.PI / 2;
        this._wake();
      } else {
        this.swap(this._lean.ty < 0 ? -1 : 1);
      }
      return;
    }
    // Released mid-flick: let it coast. A slow release just settles.
    const stale = performance.now() - d.t > 80;
    s.v = stale ? 0 : Math.max(-60, Math.min(60, d.v));
    s.mode = Math.abs(s.v) > 3 ? "coast" : "settle";
    if (e.pointerType === "touch") this._lean.tx = this._lean.ty = 0;
    this._wake();
  }

  _onKey(e) {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      this.swap(1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      this.swap(e.key === "ArrowRight" ? 1 : -1);
    } else if (e.key === "Escape") {
      this.reset();
    }
  }

  /* ------------------------------------------------------------- physics */

  _wake() {
    if (!this._canvas || this._frame) return;
    this._last = performance.now();
    this._frame = requestAnimationFrame(this._onFrame);
  }

  _onFrame(now) {
    this._frame = 0;
    // Fixed small steps: the springs stay stable on a slow frame or a background tab.
    let elapsed = Math.min(0.1, (now - this._last) / 1000);
    this._last = now;
    while (elapsed > 0) {
      const dt = Math.min(elapsed, 1 / 240);
      this._step(dt);
      elapsed -= dt;
    }
    this._draw();
    if (!this._settled()) this._frame = requestAnimationFrame(this._onFrame);
  }

  _step(dt) {
    const s = this._spin;
    if (s.mode === "coast") {
      // Bearing drag plus a little air: a hard flick runs on, then the wheel slows and stops.
      const sign = Math.sign(s.v);
      s.v -= sign * (2.2 + 0.9 * Math.abs(s.v)) * dt;
      s.x += s.v * dt;
      if (Math.abs(s.v) < 4.5) {
        // Slow enough to be caught by the next face ahead of it.
        s.target = (sign > 0 ? Math.ceil(s.x / HALF_TURN) : Math.floor(s.x / HALF_TURN)) * HALF_TURN;
        s.mode = "spring";
      }
    } else if (s.mode === "settle") {
      s.target = Math.round(s.x / HALF_TURN) * HALF_TURN;
      s.mode = "spring";
    }
    if (s.mode === "spring") {
      // Slightly under-damped: it lands, overshoots a few degrees and comes back, like a part on a spindle.
      const k = 46;
      const c = 2 * 0.62 * Math.sqrt(k);
      s.v += (k * (s.target - s.x) - c * s.v) * dt;
      s.x += s.v * dt;
      if (Math.abs(s.target - s.x) < 0.0008 && Math.abs(s.v) < 0.004) {
        s.x = s.target = ((s.target % TAU) + TAU) % TAU;
        s.v = 0;
        s.mode = "rest";
      }
    }

    const l = this._lean;
    const kl = 70;
    const cl = 2 * 0.85 * Math.sqrt(kl);
    l.vx += (kl * (l.tx - l.x) - cl * l.vx) * dt;
    l.vy += (kl * (l.ty - l.y) - cl * l.vy) * dt;
    l.x += l.vx * dt;
    l.y += l.vy * dt;

    const n = this._nut;
    const kn = 140;
    const cn = 2 * 0.45 * Math.sqrt(kn);
    n.v += (kn * (n.target - n.x) - cn * n.v) * dt;
    n.x += n.v * dt;
  }

  _settled() {
    const s = this._spin;
    const l = this._lean;
    const n = this._nut;
    return (
      !this._drag &&
      s.mode === "rest" &&
      Math.abs(l.tx - l.x) < 0.0005 &&
      Math.abs(l.ty - l.y) < 0.0005 &&
      Math.abs(l.vx) + Math.abs(l.vy) < 0.002 &&
      Math.abs(n.target - n.x) < 0.0005 &&
      Math.abs(n.v) < 0.002
    );
  }

  /* -------------------------------------------------------------- render */

  _draw() {
    const ctx = this._ctx;
    if (!ctx || !this._scale) return;
    const c = this._canvas;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, c.width, c.height);
    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);

    const yaw = this._spin.x + this._lean.y;
    const pitch = this._lean.x;
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    const cx = Math.cos(pitch);
    const sx = Math.sin(pitch);
    const nc = Math.cos(this._nut.x);
    const ns = Math.sin(this._nut.x);
    const s = this._scale;
    const f = s * (CAMERA - DEPTH / 2); // the front face, at rest, lands at exactly the static logo's scale
    const [ox, oy] = this._origin;
    const project = ([x, y, z]) => {
      const w = f / (CAMERA - z);
      return [ox + x * w, oy - y * w];
    };
    const colors = this._colors;
    const light = (n, glint) => {
      const key = Math.max(0, n[0] * KEY[0] + n[1] * KEY[1] + n[2] * KEY[2]);
      const rim = Math.max(0, n[0] * RIM[0] + n[1] * RIM[1] + n[2] * RIM[2]);
      let i = (AMBIENT + KEY_GAIN * key + RIM_GAIN * rim) / REST;
      if (glint) {
        const h = Math.max(0, n[0] * HALF[0] + n[1] * HALF[1] + n[2] * HALF[2]);
        i += Math.pow(h, 60) * 0.6;
      }
      return i;
    };

    const drawn = [];
    for (const body of SOLIDS) {
      const nut = body.kind === "torch";
      const place = (p) => {
        const q = nut ? rotateZ(p, nc, ns) : p;
        return rotate(q, cy, sy, cx, sx);
      };
      const turn = (n) => rotate(nut ? rotateZ(n, nc, ns) : n, cy, sy, cx, sx);
      const faces = [];
      for (const w of body.walls) {
        const n = turn(w.n);
        const a0 = place([w.a[0], w.a[1], DEPTH / 2]);
        const b0 = place([w.b[0], w.b[1], DEPTH / 2]);
        const b1 = place([w.b[0], w.b[1], -DEPTH / 2]);
        const a1 = place([w.a[0], w.a[1], -DEPTH / 2]);
        const mx = (a0[0] + b1[0]) / 2;
        const my = (a0[1] + b1[1]) / 2;
        const mz = (a0[2] + b1[2]) / 2;
        // Facing the camera, which sits at (0, 0, CAMERA)?
        if (n[0] * -mx + n[1] * -my + n[2] * (CAMERA - mz) <= 0) continue;
        faces.push({ z: mz, pts: [a0, b0, b1, a1].map(project), color: (nut ? colors.torchWall : colors.wall)(light(n, false)) });
      }
      faces.sort((p, q) => p.z - q.z);
      const capNormal = turn([0, 0, 1]);
      const onCap = place([body.center[0], body.center[1], DEPTH / 2]);
      const front = capNormal[0] * -onCap[0] + capNormal[1] * -onCap[1] + capNormal[2] * (CAMERA - onCap[2]) > 0;
      const z = front ? DEPTH / 2 : -DEPTH / 2;
      const n = front ? capNormal : capNormal.map((v) => -v);
      const cap = body.rings.map((ring) => ring.map(([x, y]) => project(place([x, y, z]))));
      drawn.push({
        depth: place(body.center)[2],
        faces,
        cap,
        capColor: (nut ? colors.torch : colors.face)(light(n, true)),
      });
    }
    drawn.sort((p, q) => p.depth - q.depth);

    for (const body of drawn) {
      for (const face of body.faces) {
        ctx.beginPath();
        face.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
        ctx.fillStyle = ctx.strokeStyle = face.color;
        ctx.lineWidth = 0.75;
        ctx.lineJoin = "round";
        ctx.fill();
        ctx.stroke();
      }
      ctx.beginPath();
      for (const ring of body.cap) {
        ring.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.closePath();
      }
      ctx.fillStyle = body.capColor;
      ctx.fill("evenodd");
    }
  }
}

/** Registers the element. Safe to call more than once, and on a server (it does nothing there). */
export function defineBandBLogo(name = "bandb-logo") {
  if (typeof customElements === "undefined" || customElements.get(name)) return;
  customElements.define(name, class extends BandBLogo {});
}

defineBandBLogo();
