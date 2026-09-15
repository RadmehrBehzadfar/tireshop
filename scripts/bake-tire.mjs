#!/usr/bin/env node
/**
 * Fahrenheit Tire — bake a tire spec to a GLB and transparent stills.
 *
 *   node scripts/bake-tire.mjs --sku example-winter
 *   node scripts/bake-tire.mjs --spec ./some-tire.json --port 3001
 *
 * Drives the /studio/bake harness in a real headless Chromium. It has to be a
 * real browser: the sidewall maps are drawn with document.createElement
 * ('canvas') and the render needs actual WebGL, so a Node canvas polyfill would
 * be a second, quietly different renderer. Playwright is an optional dev
 * dependency — without it, the same page works by hand in your own browser.
 *
 * Writes public/tires/<sku>/ : model.glb, hero.png, any extra named stills,
 * and manifest.json recording the spec hash, the camera and lighting the frame
 * was shot on, and a sha256 of every file written.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPEC_DIR = path.join(ROOT, "src", "lib", "tire", "specs");
const OUT_ROOT = path.join(ROOT, "public", "tires");

/** Bump when the manifest's shape changes, so old manifests stay readable. */
const PIPELINE_VERSION = 1;

const SKU_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/* ------------------------------------------------------------------ */

const USAGE = `Usage
  node scripts/bake-tire.mjs --sku <sku> [options]
  node scripts/bake-tire.mjs --spec <path/to/spec.json> [options]

Options
  --sku <name>      Spec at src/lib/tire/specs/<name>.json
  --spec <path>     A spec JSON file anywhere on disk
  --port <n>        Dev server port (default 3000)
  --host <name>     Dev server host (default 127.0.0.1)
  --out <dir>       Output root (default public/tires)
  --timeout <ms>    How long to wait for the model (default 180000)
  --headed          Show the browser, for when a bake looks wrong
  --keep-stale      Leave output files the current spec no longer produces
  -h, --help        This`;

function parseArgs(argv) {
  const opts = {
    sku: null,
    spec: null,
    port: 3000,
    host: "127.0.0.1",
    out: OUT_ROOT,
    timeout: 180_000,
    headed: false,
    keepStale: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) fail(2, `${arg} needs a value.\n\n${USAGE}`);
      return value;
    };
    switch (arg) {
      case "--sku": opts.sku = next(); break;
      case "--spec": opts.spec = next(); break;
      case "--port": opts.port = Number(next()); break;
      case "--host": opts.host = next(); break;
      case "--out": opts.out = path.resolve(ROOT, next()); break;
      case "--timeout": opts.timeout = Number(next()); break;
      case "--headed": opts.headed = true; break;
      case "--keep-stale": opts.keepStale = true; break;
      case "-h":
      case "--help": console.log(USAGE); process.exit(0); break;
      default: fail(2, `Unknown option ${arg}.\n\n${USAGE}`);
    }
  }
  if (!opts.sku && !opts.spec) fail(2, `Give it a --sku or a --spec.\n\n${USAGE}`);
  if (opts.sku && !SKU_RE.test(opts.sku)) {
    fail(2, `--sku ${opts.sku} must be lowercase letters, digits and single hyphens: it becomes a directory name.`);
  }
  if (!Number.isFinite(opts.port)) fail(2, "--port must be a number.");
  if (!Number.isFinite(opts.timeout)) fail(2, "--timeout must be a number of milliseconds.");
  return opts;
}

function fail(code, message) {
  console.error(`\n${message}\n`);
  process.exit(code);
}

const label = (text) => `\n${text}\n${"-".repeat(text.length)}`;

/* ------------------------------------------------------------------ */

const PLAYWRIGHT_MISSING = `Playwright is not installed, so there is no browser to drive.

Install it:

    npm i -D playwright && npx playwright install chromium

Or skip it — the bake page does the same job by hand, and needs nothing extra:

    npm run dev
    open http://localhost:3000/studio/bake?sku=<sku>

then press "Download GLB" and "Download stills" and move the files into
public/tires/<sku>/. The renders are identical; only the manifest is missing.`;

async function loadPlaywright() {
  try {
    return await import("playwright");
  } catch {
    fail(1, PLAYWRIGHT_MISSING);
  }
}

async function readSpecFile(opts) {
  const file = opts.spec
    ? path.resolve(process.cwd(), opts.spec)
    : path.join(SPEC_DIR, `${opts.sku}.json`);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    let hint = "";
    try {
      const available = (await readdir(SPEC_DIR))
        .filter((n) => n.endsWith(".json"))
        .map((n) => `  --sku ${n.slice(0, -5)}`)
        .join("\n");
      if (available) hint = `\n\nSpecs on hand:\n${available}`;
    } catch {
      // no specs directory yet; the missing-file message is enough
    }
    fail(1, `No spec at ${path.relative(ROOT, file)}.${hint}`);
  }
  try {
    return { file, json: JSON.parse(raw) };
  } catch (err) {
    fail(1, `${path.relative(ROOT, file)} is not valid JSON.\n\n${err.message}`);
  }
}

async function assertServerUp(base) {
  try {
    const res = await fetch(base, { method: "GET" });
    // Any HTTP answer means something is listening; the harness reports its
    // own spec errors far better than a status code can.
    if (res.status >= 500) {
      fail(1, `The dev server at ${base} answered ${res.status}. Check its terminal.`);
    }
  } catch {
    fail(
      1,
      `Nothing is listening at ${base}.\n\nStart the app first:\n\n    npm run dev\n\nthen run this again (add --port if it picked a different one).`,
    );
  }
}

/* ------------------------------------------------------------------ */

/* `glb` defaults to true when the spec leaves it out, matching parseTireSpec. */
const wantsGlb = (spec) => spec?.output?.glb === undefined || spec.output.glb === true;

async function bake(opts) {
  const { file, json } = await readSpecFile(opts);
  const sku = opts.sku ?? json?.sku;
  if (typeof sku !== "string" || !SKU_RE.test(sku)) {
    fail(1, `${path.relative(ROOT, file)} has no usable "sku". It names the output directory.`);
  }

  const base = `http://${opts.host}:${opts.port}`;
  const url = opts.spec
    ? `${base}/studio/bake?spec=${encodeURIComponent(JSON.stringify(json))}`
    : `${base}/studio/bake?sku=${encodeURIComponent(sku)}`;

  // Playwright first: its absence has a fix that does not need a dev server.
  const { chromium } = await loadPlaywright();
  await assertServerUp(base);

  const browser = await chromium.launch({
    headless: !opts.headed,
    args: [
      /* Headless Chromium has no GPU, so WebGL runs on SwiftShader — which
         recent builds refuse to use unless asked explicitly. */
      "--use-gl=angle",
      "--use-angle=swiftshader",
      "--enable-unsafe-swiftshader",
      /* Same pixels on every machine: no hinting, no display profile. */
      "--font-render-hinting=none",
      "--force-color-profile=srgb",
    ],
  });

  const problems = [];
  let result;
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 900 },
      deviceScaleFactor: 1,
    });
    page.on("pageerror", (err) => problems.push(String(err)));
    page.on("console", (msg) => {
      if (msg.type() === "error") problems.push(msg.text());
    });

    console.log(`  page   ${url}`);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: opts.timeout });
    try {
      await page.waitForFunction(() => Boolean(window.__bake), null, { timeout: opts.timeout });
    } catch {
      /* The harness renders its own validation failures as an ordinary page,
         which says far more than a timeout does. */
      const shown = await page.evaluate(() => document.body.innerText).catch(() => "");
      throw new Error(`The bake harness never became ready.\n\nThe page says:\n\n${shown.slice(0, 2000)}`);
    }
    await page.evaluate(() => window.__bake.ready);

    const meta = await page.evaluate(() => window.__bake.meta());
    console.log(`  model  ${meta.model.rootName} · ${meta.model.triangles.toLocaleString()} triangles`);

    const stills = await page.evaluate(() => window.__bake.stills());
    const glb = wantsGlb(json) ? await page.evaluate(() => window.__bake.glbBase64()) : null;

    result = { meta, stills, glb };
  } finally {
    await browser.close();
  }

  return { sku, result, problems };
}

/* ------------------------------------------------------------------ */

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

function decodeDataUrl(dataUrl) {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("still is not a data URL");
  return Buffer.from(dataUrl.slice(comma + 1), "base64");
}

async function writeOutputs(outDir, sku, { meta, stills, glb }, keepStale) {
  await mkdir(outDir, { recursive: true });

  const written = [];
  const put = async (name, buffer) => {
    await writeFile(path.join(outDir, name), buffer);
    written.push({ name, bytes: buffer.byteLength, sha256: sha256(buffer) });
  };

  if (glb) await put("model.glb", Buffer.from(glb, "base64"));
  for (const still of stills) await put(`${still.name}.png`, decodeDataUrl(still.dataUrl));

  const manifest = {
    pipeline: { script: "scripts/bake-tire.mjs", version: PIPELINE_VERSION },
    sku,
    displayName: meta.displayName,
    size: meta.size,
    specHash: meta.specHash,
    spec: JSON.parse(meta.canonicalSpec),
    dims: meta.dims,
    dimsSource: meta.dimsSource,
    model: meta.model,
    camera: meta.camera,
    lighting: meta.lighting,
    renderer: meta.renderer,
    groundShadow: meta.groundShadow,
    still: meta.still,
    files: written,
    warnings: meta.warnings,
  };
  /* Deliberately no timestamp: two bakes of one spec must produce two
     identical manifests, or the hash is not telling anyone anything. */
  const manifestBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(path.join(outDir, "manifest.json"), manifestBuffer);
  const manifestBytes = manifestBuffer.byteLength;

  const removed = [];
  if (!keepStale) {
    const keep = new Set([...written.map((f) => f.name), "manifest.json"]);
    for (const name of await readdir(outDir)) {
      if (keep.has(name)) continue;
      if (!name.endsWith(".png") && name !== "model.glb") continue;
      await unlink(path.join(outDir, name));
      removed.push(name);
    }
  }

  return { written, removed, manifest, manifestBytes };
}

/* ------------------------------------------------------------------ */

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  console.log(label("Fahrenheit Tire · bake"));

  const { sku, result, problems } = await bake(opts);
  const outDir = path.join(opts.out, sku);
  const { written, removed, manifestBytes } = await writeOutputs(outDir, sku, result, opts.keepStale);

  console.log(label(`Wrote ${path.relative(ROOT, outDir)}`));
  const line = (name, bytes, hash = "") =>
    console.log(`  ${name.padEnd(18)} ${String(Math.round(bytes / 1024)).padStart(7)} KB  ${hash}`);
  for (const f of written) line(f.name, f.bytes, f.sha256.slice(0, 12));
  line("manifest.json", manifestBytes);
  for (const name of removed) console.log(`  removed ${name} (the spec no longer produces it)`);

  const warnings = result.meta.warnings ?? [];
  if (warnings.length) {
    console.log(label(`${warnings.length} warning${warnings.length === 1 ? "" : "s"}`));
    for (const w of warnings) console.log(`  · ${w}`);
  }
  if (problems.length) {
    console.log(label("Browser console"));
    for (const p of problems.slice(0, 20)) console.log(`  · ${p}`);
  }

  /* One warning is not advice — it means the geometry ignored the spec and
     every file just written is the wrong tire. */
  if ((result.meta.model?.optsVersion ?? 0) < 2) {
    fail(
      1,
      "tire-model.js did not accept the build overrides, so this is the reference\n" +
        "225/65R17 with its stock tread, not the tire in the spec. Do not upload it.",
    );
  }

  console.log(
    `\nDrop them in as /tires/${sku}/hero.png and /tires/${sku}/model.glb.\n`,
  );
}

main().catch((err) => {
  fail(1, err?.stack ?? String(err));
});
