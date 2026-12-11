#!/usr/bin/env node
/**
 * BandB — writes every logo file from the one geometry in src/lib/brand/mark.js.
 *
 *   npm run brand
 *
 * public/logo-*.svg       for anything outside the app: print and sign vendors,
 *                         email, partner pages. Colour files on dark and light,
 *                         one single-colour file, the favicon tile.
 * src/app/icon.svg        the favicon, which Next serves and links on every page.
 * src/app/favicon.ico     the same tile, 16/32/48px, for anything that asks for /favicon.ico.
 * src/app/apple-icon.png  180px, for a phone's home screen.
 * brand-kit/              the portable logo: the interactive element, its
 *                         geometry, the SVG files and a demo page, for another
 *                         website. Copy the folder; it needs nothing else.
 *
 * The rasters are drawn by Chromium (Playwright) and packed by Python's
 * Pillow; with either missing, the SVGs are still written and the rasters
 * are skipped with a note. A test (src/lib/brand/__tests__/brand-kit.test.mjs)
 * fails when any written file no longer matches the geometry.
 */

import { copyFileSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const brand = await import(pathToFileURL(path.join(root, "src/lib/brand/mark.js")).href);
const { svgMarkup, COLORS, LOCKUP_SIZES } = brand;

/** Every SVG file, by name: what goes in public/ and in the kit. Exported for the freshness test. */
export function logoFiles() {
  const files = {};
  for (const variant of ["primary", "horizontal", "stacked", "icon"]) {
    const height = LOCKUP_SIZES[variant];
    files[`logo-${variant}.svg`] = svgMarkup(variant, { ink: COLORS.chrome, height });
    files[`logo-${variant}-light.svg`] = svgMarkup(variant, { ink: COLORS.void, height, light: true });
  }
  files["logo-mono.svg"] = svgMarkup("mono", { height: 96 });
  files["logo-tile.svg"] = svgMarkup("tile", { ink: COLORS.chrome, height: 96 });
  return files;
}

const KIT_SOURCES = ["mark.js", "bandb-logo.js"];

/**
 * The kit's demo page. Each <bandb-logo> carries its static SVG inside it, so
 * the page shows the logo even where the script cannot run (opened straight
 * from the disk, where browsers refuse to load modules, or with JavaScript off).
 */
export function kitPage() {
  const inner = (variant, opts = {}) => svgMarkup(variant, { title: "BandB", ...opts });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BandB — the mark</title>
<link rel="icon" href="svg/logo-tile.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Archivo:wght@800;900&family=Barlow:wght@400;500&family=JetBrains+Mono:wght@500&display=swap">
<style>
  :root { --void:#0C0F12; --panel:#14181D; --edge:#2A323B; --steel:#8A99A8; --chrome:#E8EDF2; --torch:#FF5B04; }
  * { box-sizing: border-box; }
  html { background: var(--void); color: var(--chrome); }
  body { margin: 0; font: 400 16px/1.6 Barlow, system-ui, sans-serif; }
  main { max-width: 1120px; margin: 0 auto; padding: 48px 24px 96px; display: grid; gap: 48px; }
  /* Before the script runs, and if it never does: the plain logo, sized like the live one. */
  bandb-logo { display: inline-block; line-height: 0; }
  bandb-logo > svg { display: block; height: 100%; width: auto; }
  .eyebrow, .hint, code, .tag { font-family: "JetBrains Mono", ui-monospace, monospace; }
  .eyebrow { color: var(--torch); font-size: 12px; letter-spacing: .18em; text-transform: uppercase; margin: 0; }
  h1 { font: 900 clamp(36px, 6vw, 64px)/1 Archivo, system-ui, sans-serif; letter-spacing: -.035em; text-transform: uppercase; margin: 12px 0 0; text-wrap: balance; }
  h2 { font: 800 24px/1.2 Archivo, system-ui, sans-serif; letter-spacing: -.02em; text-transform: uppercase; margin: 0; }
  p { margin: 0; color: var(--steel); max-width: 64ch; }
  .stage { position: relative; display: grid; place-items: center; gap: 28px; padding: 72px 16px; background: var(--panel); border: 1px solid var(--edge); overflow: hidden;
    clip-path: polygon(0 0, calc(100% - 14px) 0, 100% 14px, 100% 100%, 14px 100%, 0 calc(100% - 14px)); }
  .stage bandb-logo { height: clamp(140px, 28vw, 260px); color: var(--chrome); }
  .hint { color: var(--steel); font-size: 12px; letter-spacing: .14em; text-transform: uppercase; text-align: center; }
  .controls { display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; }
  button { font: 500 12px/1 "JetBrains Mono", ui-monospace, monospace; letter-spacing: .14em; text-transform: uppercase; color: var(--chrome);
    background: transparent; border: 1px solid var(--edge); padding: 12px 16px; cursor: pointer;
    clip-path: polygon(0 0, calc(100% - 9px) 0, 100% 9px, 100% 100%, 9px 100%, 0 calc(100% - 9px)); }
  button:hover { border-color: var(--steel); }
  :focus-visible { outline: 2px solid var(--torch); outline-offset: 2px; }
  .grid { display: grid; gap: 16px; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); }
  .card { display: grid; gap: 16px; align-content: start; padding: 24px; border: 1px solid var(--edge); background: var(--panel); }
  .card.light { background: var(--chrome); border-color: var(--chrome); color: var(--void); }
  .card.light p { color: var(--void); }
  .bar { display: flex; align-items: center; gap: 24px; height: 64px; padding: 0 16px; border: 1px solid var(--edge); background: var(--panel); }
  .bar a { color: var(--chrome); display: inline-flex; }
  .bar span { font: 500 12px/1 "JetBrains Mono", monospace; letter-spacing: .14em; color: var(--steel); }
  pre { margin: 0; padding: 20px; overflow-x: auto; background: var(--panel); border: 1px solid var(--edge); font-size: 13px; line-height: 22px; }
  code { color: var(--chrome); }
  @media (prefers-reduced-motion: reduce) { .controls { display: none; } }
</style>
<script type="module" src="./bandb-logo.js"></script>
</head>
<body>
<main>
  <header>
    <p class="eyebrow">BandB · the mark</p>
    <h1>B, and B turned over.</h1>
    <p style="margin-top:16px">A B and the same B seen from behind, with the diamond for the &ldquo;and&rdquo;. It is a solid object:
      spin it like a wheel on a balancer and it always comes to rest on the logo, because each letter, turned half a revolution, is the other.</p>
  </header>

  <section class="stage" aria-label="The mark, to handle">
    <bandb-logo id="mark" behavior="play" intro>${inner("icon", { tokens: false })}</bandb-logo>
    <p class="hint">Drag to spin · Flick it · Tap to turn it over · Tap the diamond</p>
    <div class="controls">
      <button type="button" data-do="swap">Turn it over</button>
      <button type="button" data-do="spin">Spin it</button>
      <button type="button" data-do="reset">Square it up</button>
    </div>
  </section>

  <section class="grid" aria-label="In use">
    <div class="card">
      <h2>In a header</h2>
      <div class="bar"><a href="#" aria-label="BandB, home"><bandb-logo variant="horizontal" behavior="hover" style="height:26px">${inner("horizontal", { title: null })}</bandb-logo></a><span>TIRES</span><span>STORAGE</span></div>
      <p>behavior="hover": one half turn when the pointer arrives. A tap still follows the link.</p>
    </div>
    <div class="card light">
      <h2>On a light ground</h2>
      <bandb-logo variant="primary" behavior="hover" style="height:52px">${inner("primary", { light: true })}</bandb-logo>
      <p>Set the element&rsquo;s colour and the shading follows: dark plates catch the light instead of going grey.</p>
    </div>
  </section>

  <section style="display:grid;gap:16px">
    <h2>Use it on another site</h2>
    <p>Copy this folder. Serve it like any other files (a module script will not load from a file opened straight off the disk). Then:</p>
    <pre><code>&lt;script type="module" src="/bandb/bandb-logo.js"&gt;&lt;/script&gt;

&lt;bandb-logo behavior="play" style="height:240px; color:#E8EDF2"&gt;&lt;/bandb-logo&gt;</code></pre>
    <p>Attributes: <code>variant</code> mark | horizontal | primary | stacked · <code>behavior</code> play | hover | none · <code>intro</code> · <code>label</code>.
      Methods: <code>swap()</code>, <code>spin(turnsPerSecond)</code>, <code>reset()</code>. Everything else is in README.md.</p>
  </section>
</main>
<script type="module">
  const mark = document.getElementById("mark");
  for (const button of document.querySelectorAll("[data-do]")) {
    button.addEventListener("click", () => {
      const action = button.dataset.do;
      if (action === "swap") mark.swap(1);
      else if (action === "spin") mark.spin(2.5);
      else mark.reset();
    });
  }
</script>
</body>
</html>
`;
}

function write(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  console.log(`  ${path.relative(root, file)}`);
}

async function rasters() {
  let chromium;
  try {
    ({ chromium } = createRequire(path.join(root, "package.json"))("playwright"));
  } catch {
    console.log("  (Playwright is not installed: favicon.ico and apple-icon.png left as they are)");
    return;
  }
  const work = path.join(tmpdir(), `bandb-icons-${process.pid}`);
  mkdirSync(work, { recursive: true });
  const tile = svgMarkup("tile", { ink: COLORS.chrome, title: null });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    for (const size of [16, 32, 48, 180]) {
      await page.setViewportSize({ width: size, height: size });
      await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${tile}`);
      await page.screenshot({ path: path.join(work, `${size}.png`), omitBackground: true });
    }
  } finally {
    await browser.close();
  }
  copyFileSync(path.join(work, "180.png"), path.join(root, "src/app/apple-icon.png"));
  console.log("  src/app/apple-icon.png");
  const py = spawnSync(
    "python",
    [
      "-c",
      "import sys;from PIL import Image;w=sys.argv[1];im=[Image.open(f'{w}/{s}.png') for s in (16,32,48)];im[2].save(sys.argv[2],format='ICO',sizes=[(16,16),(32,32),(48,48)],append_images=im[:2])",
      work,
      path.join(root, "src/app/favicon.ico"),
    ],
    { encoding: "utf8" },
  );
  if (py.status === 0) console.log("  src/app/favicon.ico");
  else console.log(`  (Pillow unavailable: favicon.ico left as it is) ${py.stderr?.trim().split("\n").pop() ?? ""}`);
  rmSync(work, { recursive: true, force: true });
}

async function main() {
  console.log("BandB · writing the logo files");
  const files = logoFiles();
  for (const [name, svg] of Object.entries(files)) {
    write(path.join(root, "public", name), svg);
    write(path.join(root, "brand-kit", "svg", name), svg);
  }
  write(path.join(root, "src/app/icon.svg"), svgMarkup("tile", { ink: COLORS.chrome, title: null }));
  for (const name of KIT_SOURCES) {
    write(path.join(root, "brand-kit", name), readFileSync(path.join(root, "src/lib/brand", name)));
  }
  write(path.join(root, "brand-kit", "index.html"), kitPage());
  if (!process.argv.includes("--no-rasters")) await rasters();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
