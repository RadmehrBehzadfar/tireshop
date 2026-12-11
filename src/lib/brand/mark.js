/* BandB — the mark's geometry. The one source every rendering of the logo
   draws from: the React <Logo>, the interactive <bandb-logo> element, the
   files in public/ and the portable kit in brand-kit/.

   Plain JavaScript with no imports and no DOM, so it runs in a server
   component, a browser, a build script and anybody else's website unchanged.

   ── CONSTRUCTION ───────────────────────────────────────────────────────────
   One B, built like a machined part: straight bars, 45° chamfers, no curves.
   Beside it, the same B turned over (ᗺ). The two face each other across a
   slot, and where their waist notches meet they open a diamond-shaped pocket.
   The Torch diamond sits in that pocket: it is the "and".

   Turn the pair half a revolution about the slot and each letter lands where
   the other was, seen from behind — which is the other letter. The mark looks
   the same every 180°. The interactive element is built on that: you can spin
   it like a wheel on a balancer, and it always settles back on the logo.

   Units: the mark is 96 units tall. Everything is measured in those units, y
   down, origin at the top-left of the left B.
   ────────────────────────────────────────────────────────────────────────── */

/* ---------------------------------------------------------------- the grid */

export const UNITS = Object.freeze({
  height: 96,
  stem: 19, // the B's spine
  bowl: 18, // the right-hand stroke of each bowl
  top: 15, // top bar
  bottom: 16, // bottom bar
  waistY: 46, // centre line of the waist, above centre so the top bowl is the smaller
  waist: 13, // waist bar
  diagonal: 14, // the chamfered strokes, measured square to the cut
  reach: 64, // how far each bowl reaches from the spine
  chamferTop: 24,
  chamferBottom: 24,
  notch: 15, // depth of the waist notch
  slot: 12, // the gap between the two letters
  clearance: 4.5, // between the diamond and the chamfers around it
});


/* ---------------------------------------------------------------- geometry */

const r3 = (v) => Math.round(v * 1000) / 1000;

/**
 * Insets a convex polygon edge by edge. `distances[i]` belongs to the edge from
 * vertex i to vertex i+1. Each edge's line moves inward by its own distance
 * and consecutive lines are intersected, so a 19-unit bowl stroke and a
 * 15.5-unit chamfer stay true to their own weights.
 */
function inset(points, distances) {
  const n = points.length;
  let area = 0;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % n];
    area += x1 * y2 - x2 * y1;
  }
  const sign = area > 0 ? 1 : -1;
  const lines = points.map(([x1, y1], i) => {
    const [x2, y2] = points[(i + 1) % n];
    const len = Math.hypot(x2 - x1, y2 - y1);
    // Inward normal for this winding.
    const nx = (-(y2 - y1) / len) * sign;
    const ny = ((x2 - x1) / len) * sign;
    const d = distances[i];
    return { px: x1 + nx * d, py: y1 + ny * d, dx: x2 - x1, dy: y2 - y1 };
  });
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = lines[(i - 1 + n) % n];
    const b = lines[i];
    const det = a.dx * b.dy - a.dy * b.dx;
    const t = ((b.px - a.px) * b.dy - (b.py - a.py) * b.dx) / det;
    out.push([r3(a.px + a.dx * t), r3(a.py + a.dy * t)]);
  }
  // Inward lines can pass each other on a short edge; drop the repeats that leaves.
  return out.filter((p, i) => {
    const q = out[(i + 1) % out.length];
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.01;
  });
}

/**
 * Builds the mark from a set of units. The logo is buildMark(UNITS); the
 * function is exported so a proportion study can draw variants with the same
 * construction.
 */
export function buildMark(U) {
const MARK_WIDTH = 2 * U.reach + U.slot;
const CX = MARK_WIDTH / 2;
const spine = U.spineChamfer ?? 0;
const notchX = U.reach - U.notch;
const waistTop = U.waistY - U.notch;
const waistBottom = U.waistY + U.notch;

/** The left B's silhouette, clockwise from the top of the spine. */
const OUTER = [
  ...(spine ? [[0, spine], [spine, 0]] : [[0, 0]]),
  [U.reach - U.chamferTop, 0],
  [U.reach, U.chamferTop],
  [U.reach, waistTop],
  [notchX, U.waistY],
  [U.reach, waistBottom],
  [U.reach, U.height - U.chamferBottom],
  [U.reach - U.chamferBottom, U.height],
  ...(spine ? [[spine, U.height], [0, U.height - spine]] : [[0, U.height]]),
];

const TOP_BOWL = [
  [0, 0],
  [U.reach - U.chamferTop, 0],
  [U.reach, U.chamferTop],
  [U.reach, waistTop],
  [notchX, U.waistY],
  [0, U.waistY],
];

const BOTTOM_BOWL = [
  [0, U.waistY],
  [notchX, U.waistY],
  [U.reach, waistBottom],
  [U.reach, U.height - U.chamferBottom],
  [U.reach - U.chamferBottom, U.height],
  [0, U.height],
];

const COUNTERS = [
  inset(TOP_BOWL, [U.top, U.diagonal, U.bowl, U.diagonal, U.waist / 2, U.stem]),
  inset(BOTTOM_BOWL, [U.waist / 2, U.diagonal, U.bowl, U.diagonal, U.bottom, U.stem]),
];

const mirror = (points) => points.map(([x, y]) => [r3(MARK_WIDTH - x), y]).reverse();

/* Half-diagonal of the diamond: the pocket's half-width, less the clearance measured square to the chamfers. */
const DIAMOND_RADIUS = r3(U.slot / 2 + U.notch - U.clearance * Math.SQRT2);

const DIAMOND = [
  [CX, r3(U.waistY - DIAMOND_RADIUS)],
  [r3(CX + DIAMOND_RADIUS), U.waistY],
  [CX, r3(U.waistY + DIAMOND_RADIUS)],
  [r3(CX - DIAMOND_RADIUS), U.waistY],
];

return Object.freeze({
  width: MARK_WIDTH,
  height: U.height,
  centerX: CX,
  waistY: U.waistY,
  letters: [
    { outline: OUTER, holes: COUNTERS },
    { outline: mirror(OUTER), holes: COUNTERS.map(mirror) },
  ],
  diamond: DIAMOND,
});
}

/**
 * The mark as polygons, for anything that builds geometry from it (the
 * interactive element extrudes these). Each letter is an outline plus its
 * two counters; the diamond is a single outline.
 */
export const MARK = buildMark(UNITS);
export const MARK_WIDTH = MARK.width;
export const MARK_HEIGHT = MARK.height;

/* ------------------------------------------------------------------- paths */

const ring = (points) => `M${points.map(([x, y]) => `${r3(x)} ${r3(y)}`).join("L")}Z`;

/** SVG path data for a mark's two letters (counters cut with the even-odd rule) and its diamond. */
export function markPaths(mark = MARK) {
  return {
    letters: mark.letters.map((l) => ring(l.outline) + l.holes.map(ring).join("")).join(""),
    diamond: ring(mark.diamond),
  };
}

export const { letters: LETTERS_PATH, diamond: DIAMOND_PATH } = markPaths();

/* ---------------------------------------------------------------- wordmark */

/**
 * Outlines taken from the site's own Archivo (wght 900) and JetBrains Mono
 * (wght 500) binaries, in 1000ths of an em, y down. `a` is the advance. Archivo
 * applies no kerning to any pair in "BandB", which was checked against
 * Chromium's shaping, so the advances are the whole story. Regenerate from the
 * fonts rather than editing by hand: nudged outlines stop being Archivo.
 */
const ARCHIVO_900 = {
  B: { a: 778, d: "M74 0V-688H532Q584 -688 627 -666.5Q670 -645 696 -607Q722 -569 722 -519Q722 -469 706 -437Q690 -405 664 -386.5Q638 -368 607 -359V-355Q643 -347 672.5 -327.5Q702 -308 720 -273Q738 -238 738 -183Q738 -128 711 -87Q684 -46 639 -23Q594 0 538 0ZM295 -160H463Q486 -160 500 -176Q514 -192 514 -224Q514 -239 507.5 -251.5Q501 -264 489.5 -271Q478 -278 463 -278H295ZM295 -420H447Q463 -420 474 -427.5Q485 -435 491.5 -449Q498 -463 498 -484Q498 -506 483 -521.5Q468 -537 447 -537H295Z" },
  a: { a: 667, d: "M216 12Q175 12 141 4.5Q107 -3 82 -20.5Q57 -38 43.5 -66.5Q30 -95 30 -136Q30 -195 54.5 -232Q79 -269 126 -289Q173 -309 240.5 -316.5Q308 -324 395 -324V-350Q395 -372 384.5 -385.5Q374 -399 357 -406Q340 -413 318 -413Q301 -413 283 -409Q265 -405 253.5 -395Q242 -385 242 -367V-363H46Q45 -367 45 -370Q45 -373 45 -377Q45 -426 76.5 -462.5Q108 -499 169.5 -519.5Q231 -540 321 -540Q394 -540 456 -524Q518 -508 556 -470.5Q594 -433 594 -368V-162Q594 -146 602 -134.5Q610 -123 626 -123H662V-8Q650 -1 622.5 5.5Q595 12 558 12Q518 12 488 4Q458 -4 439.5 -19Q421 -34 414 -54H407Q386 -35 358.5 -20Q331 -5 296 3.5Q261 12 216 12ZM297 -112Q316 -112 333.5 -117.5Q351 -123 365 -132.5Q379 -142 387 -155.5Q395 -169 395 -185V-230Q336 -230 299.5 -221Q263 -212 246 -197Q229 -182 229 -162Q229 -142 239 -131Q249 -120 264.5 -116Q280 -112 297 -112Z" },
  n: { a: 667, d: "M60 0V-528H223L236 -448H243Q264 -479 292 -499.5Q320 -520 354 -530Q388 -540 424 -540Q487 -540 527.5 -516.5Q568 -493 588 -449Q608 -405 608 -342V0H409V-318Q409 -335 404.5 -348.5Q400 -362 392 -372Q384 -382 371.5 -387.5Q359 -393 342 -393Q317 -393 298.5 -381.5Q280 -370 269.5 -351.5Q259 -333 259 -310V0Z" },
  d: { a: 667, d: "M259 12Q189 12 139 -18.5Q89 -49 62.5 -110.5Q36 -172 36 -265Q36 -357 62.5 -418Q89 -479 139 -509.5Q189 -540 259 -540Q287 -540 313.5 -533.5Q340 -527 362.5 -513.5Q385 -500 400 -479H407V-725H606V0H444L430 -75H423Q395 -30 353 -9Q311 12 259 12ZM321 -135Q352 -135 371.5 -150Q391 -165 400 -190.5Q409 -216 409 -247V-280Q409 -303 404 -323.5Q399 -344 388.5 -359.5Q378 -375 361 -384Q344 -393 321 -393Q290 -393 271 -380Q252 -367 243.5 -344Q235 -321 235 -290V-237Q235 -206 243.5 -183Q252 -160 271 -147.5Q290 -135 321 -135Z" },
};
/** Ink extents in the same units, for aligning on ink rather than on advance boxes. */
const ARCHIVO_INK = { B: [74, 738], a: [30, 662], n: [60, 608], d: [36, 606], ascender: 725 };

const MONO_500 = {
  T: { a: 600, d: "M246 0L246 -631.3L50.5 -631.3L50.5 -730.7L549.5 -730.7L549.5 -631.3L354 -631.3L354 0L246 0Z" },
  I: { a: 600, d: "M97.5 0L97.5 -96.4L245.3 -96.4L245.3 -633.6L97.5 -633.6L97.5 -730L502.5 -730L502.5 -633.6L354.7 -633.6L354.7 -96.4L502.5 -96.4L502.5 0L97.5 0Z" },
  R: { a: 600, d: "M83.9 0L83.9 -730L312.6 -730Q381.5 -730 432.9 -703.4Q484.3 -676.7 512.6 -628.8Q541 -580.9 541 -516.4Q541 -443.3 503.7 -389.4Q466.4 -335.5 402.5 -314L551 0L427.9 0L294.5 -299.8L191.6 -299.8L191.6 0L83.9 0ZM191.6 -395.5L312.6 -395.5Q366.8 -395.5 398.9 -427.8Q430.9 -460.2 430.9 -514.3Q430.9 -569.7 398.9 -602Q366.8 -634.3 312.6 -634.3L191.6 -634.3L191.6 -395.5Z" },
  E: { a: 600, d: "M94 0L94 -730L523 -730L523 -634.2L200.4 -634.2L200.4 -426.8L488 -426.8L488 -331.7L200.4 -331.7L200.4 -95.8L523 -95.8L523 0L94 0Z" },
};
const MONO_INK = { T: [50.5, 549.5], E: [94, 523], cap: 730.7 };

export const WORD = "BandB";
export const DESCRIPTOR = "TIRE";
/** The locked display tracking, the same as every Archivo heading on the site. */
const TRACK = -0.035;
const MONO_TRACK = 0.42;

/**
 * Sets a run of outlined glyphs. Returns the parts and where the ink starts and
 * stops, so lockups align on what is drawn, not on sidebearings.
 */
function setRun(font, text, size, tracking, x, baseline, role) {
  const scale = size / 1000;
  const parts = [];
  let pen = x;
  for (const ch of text) {
    parts.push({ d: font[ch].d, role, transform: `translate(${r3(pen)} ${r3(baseline)}) scale(${r3(scale)})` });
    pen += font[ch].a * scale + tracking * size;
  }
  return { parts, end: pen };
}

function wordmark(size, x, baseline, role = "ink") {
  const run = setRun(ARCHIVO_900, WORD, size, TRACK, x, baseline, role);
  const scale = size / 1000;
  const lastPen = run.end - (ARCHIVO_900.B.a * scale + TRACK * size);
  return {
    parts: run.parts,
    inkLeft: x + ARCHIVO_INK.B[0] * scale,
    inkRight: lastPen + ARCHIVO_INK.B[1] * scale,
    inkTop: baseline - ARCHIVO_INK.ascender * scale,
  };
}

function descriptor(size, inkLeft, baseline) {
  const scale = size / 1000;
  const x = inkLeft - MONO_INK.T[0] * scale;
  const run = setRun(MONO_500, DESCRIPTOR, size, MONO_TRACK, x, baseline, "steel");
  const lastPen = run.end - (MONO_500.E.a * scale + MONO_TRACK * size);
  return { parts: run.parts, inkRight: lastPen + MONO_INK.E[1] * scale, inkTop: baseline - MONO_INK.cap * scale };
}

function descriptorWidth(size) {
  const scale = size / 1000;
  return (MONO_500.T.a + MONO_500.I.a + MONO_500.R.a) * scale + 3 * MONO_TRACK * size + MONO_INK.E[1] * scale - MONO_INK.T[0] * scale;
}

function wordmarkInkWidth(size) {
  const w = wordmark(size, 0, 0);
  return w.inkRight - w.inkLeft;
}

/* ----------------------------------------------------------------- lockups */

function markParts(x, y, height, single = false) {
  const s = height / MARK_HEIGHT;
  const transform = `translate(${r3(x)} ${r3(y)}) scale(${r3(s)})`;
  return [
    { d: LETTERS_PATH, role: "ink", transform, evenOdd: true, part: "letters" },
    { d: DIAMOND_PATH, role: single ? "ink" : "torch", transform, part: "diamond" },
  ];
}

/**
 * Every lockup, at its native size (the mark's height in px is the size the
 * lockup is drawn at; scale the whole SVG from there). A part's `role` is
 * "ink" (Chrome on dark, Void on light: it takes currentColor), "torch" or
 * "steel".
 *
 *   primary     mark beside BandB, over TIRE in mono. Header of a document, signage.
 *   horizontal  mark beside BandB on one line. The site header, email, receipts.
 *   stacked     mark over BandB over TIRE. Social, window vinyl, workwear.
 *   icon        the mark alone.
 *   mono        the mark alone in one colour, diamond included. Embroidery, vinyl, a stamp.
 *   tile        the mark on a Void plate. Favicon, app icon, avatar.
 */
export const LOCKUP_SIZES = Object.freeze({ primary: 60, horizontal: 44, stacked: 72, icon: 96, mono: 96, tile: 96 });

export function lockup(variant = "horizontal") {
  const markH = LOCKUP_SIZES[variant];
  const markW = (markH * MARK_WIDTH) / MARK_HEIGHT;
  if (variant === "icon" || variant === "mono") {
    return { variant, viewBox: [0, 0, MARK_WIDTH, MARK_HEIGHT], markBox: [0, 0, MARK_WIDTH, MARK_HEIGHT], parts: markParts(0, 0, MARK_HEIGHT, variant === "mono") };
  }
  if (variant === "tile") {
    // The UI chamfer: top-right and bottom-left only.
    const c = 16;
    const plate = { d: `M0 0H${96 - c}L96 ${c}V96H${c}L0 ${96 - c}Z`, role: "void", part: "plate" };
    const w = 74;
    const h = (w * MARK_HEIGHT) / MARK_WIDTH;
    return { variant, viewBox: [0, 0, 96, 96], markBox: [11, (96 - h) / 2, w, h], parts: [plate, ...markParts(11, (96 - h) / 2, h)] };
  }
  if (variant === "primary") {
    const word = wordmark(44, markW + 20, 32);
    const desc = descriptor(12, word.inkLeft, markH);
    const right = Math.max(word.inkRight, desc.inkRight);
    return { variant, viewBox: [0, 0, r3(right), markH], markBox: [0, 0, markW, markH], parts: [...markParts(0, 0, markH), ...word.parts, ...desc.parts] };
  }
  if (variant === "horizontal") {
    const size = 38;
    const cap = 0.686 * size;
    const word = wordmark(size, markW + 14, markH / 2 + cap / 2);
    return { variant, viewBox: [0, 0, r3(word.inkRight), markH], markBox: [0, 0, markW, markH], parts: [...markParts(0, 0, markH), ...word.parts] };
  }
  // stacked
  const size = 40;
  const wordW = wordmarkInkWidth(size);
  const width = Math.max(markW, wordW);
  const baseline = markH + 18 + 0.686 * size;
  const word = wordmark(size, (width - wordW) / 2 - ARCHIVO_INK.B[0] * (size / 1000), baseline);
  const descW = descriptorWidth(12);
  const desc = descriptor(12, (width - descW) / 2, baseline + 22);
  return {
    variant,
    viewBox: [0, 0, r3(width), r3(baseline + 22)],
    markBox: [(width - markW) / 2, 0, markW, markH],
    parts: [...markParts((width - markW) / 2, 0, markH), ...word.parts, ...desc.parts],
  };
}

/* ------------------------------------------------------------------ markup */

/** Brand values, as fallbacks behind the site's CSS tokens. */
export const COLORS = Object.freeze({ void: "#0C0F12", chrome: "#E8EDF2", steel: "#8A99A8", torch: "#FF5B04" });

/**
 * A complete, self-contained SVG for a lockup. `ink` defaults to currentColor
 * so the file takes the colour of whatever it is placed in; pass a hex to fix
 * it. `theme: "light"` swaps Steel for Void-on-Chrome legibility.
 */
export function svgMarkup(variant = "horizontal", { ink = "currentColor", title = "BandB", height, tokens = false, light = false } = {}) {
  const l = lockup(variant);
  const [x, y, w, h] = l.viewBox;
  const steel = tokens ? `var(--color-steel, ${COLORS.steel})` : COLORS.steel;
  const color = {
    ink,
    torch: tokens ? `var(--color-torch, ${COLORS.torch})` : COLORS.torch,
    // On a light ground Steel is too faint to carry TIRE; it takes the ink instead.
    steel: light ? ink : steel,
    void: tokens ? `var(--color-void, ${COLORS.void})` : COLORS.void,
  };
  const size = height ? ` height="${height}" width="${r3((height * w) / h)}"` : "";
  const body = l.parts
    .map(
      (p) =>
        `<path${p.part ? ` data-part="${p.part}"` : ""} d="${p.d}" fill="${color[p.role]}"${p.evenOdd ? ' fill-rule="evenodd"' : ""}${p.transform ? ` transform="${p.transform}"` : ""}/>`,
    )
    .join("");
  const label = title ? ` role="img" aria-label="${title}"><title>${title}</title>` : ` aria-hidden="true">`;
  // currentColor in a file opened on its own resolves to black; that is the intended one-colour file.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${x} ${y} ${w} ${h}"${size}${label}${body}</svg>`;
}
