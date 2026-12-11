/* The BandB mark's geometry, and the files written from it.
   The promises tested here are the ones the logo is built on: the two letters
   are exact mirror images, so a half turn about the slot gives back the same
   mark; the counters are cut inside the letters with real metal left around
   them; the diamond clears every cut by the same amount; and every file that
   ships (public/, brand-kit/, the favicon) still matches the geometry. */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { MARK, UNITS, lockup, svgMarkup, markPaths, LOCKUP_SIZES } from "../mark.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const [left, right] = MARK.letters;

function inside([x, y], ring) {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function pointToSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/** Least distance between two polygons' outlines (they do not cross, so vertex-to-edge is enough). */
function gap(a, b) {
  let best = Infinity;
  for (const [p, q] of [[a, b], [b, a]]) {
    for (const v of p) {
      for (let i = 0; i < q.length; i++) best = Math.min(best, pointToSegment(v, q[i], q[(i + 1) % q.length]));
    }
  }
  return best;
}

const key = (points) => points.map(([x, y]) => `${x.toFixed(3)},${y.toFixed(3)}`).sort().join(" ");

describe("the mark", () => {
  test("the second B is the first turned over: a mirror image across the slot", () => {
    const mirrored = left.outline.map(([x, y]) => [MARK.width - x, y]);
    assert.equal(key(right.outline), key(mirrored));
    left.holes.forEach((hole, i) => {
      assert.equal(key(right.holes[i]), key(hole.map(([x, y]) => [MARK.width - x, y])));
    });
  });

  test("so half a turn about the slot gives back the same mark", () => {
    // A half turn about the vertical axis sends x to width - x and shows each plate from behind:
    // the left B lands on the right as its own mirror image, which is the right letter.
    const turned = [...left.outline, ...right.outline].map(([x, y]) => [MARK.width - x, y]);
    assert.equal(key(turned), key([...right.outline, ...left.outline]));
    assert.equal(key(MARK.diamond.map(([x, y]) => [MARK.width - x, y])), key(MARK.diamond));
  });

  test("the letters stand a slot apart and the diamond sits on the axis between them", () => {
    const leftEdge = Math.max(...left.outline.map(([x]) => x));
    const rightEdge = Math.min(...right.outline.map(([x]) => x));
    assert.equal(Math.round((rightEdge - leftEdge) * 1000) / 1000, UNITS.slot);
    assert.equal(MARK.centerX, MARK.width / 2);
    assert.ok(MARK.diamond.every(([x]) => Math.abs(x - MARK.centerX) <= UNITS.slot / 2 + UNITS.notch));
  });

  test("every counter is cut inside its letter, with metal left all round it", () => {
    for (const letter of MARK.letters) {
      for (const hole of letter.holes) {
        assert.ok(hole.length >= 4, "a counter is a closed shape");
        for (const v of hole) assert.ok(inside(v, letter.outline), `counter vertex ${v} is inside the letter`);
        // The thinnest stroke in the mark is the waist; nothing may be cut thinner.
        assert.ok(gap(hole, letter.outline) >= UNITS.waist / 2 - 0.01, `stroke ${gap(hole, letter.outline)}`);
      }
      assert.ok(gap(letter.holes[0], letter.holes[1]) >= UNITS.waist - 0.01, "the waist bar keeps its weight");
    }
  });

  test("the diamond clears every cut around it by the stated clearance", () => {
    for (const letter of MARK.letters) {
      assert.ok(Math.abs(gap(MARK.diamond, letter.outline) - UNITS.clearance) < 0.01, `clearance ${gap(MARK.diamond, letter.outline)}`);
    }
  });

  test("the path data draws exactly the polygons", () => {
    const { letters, diamond } = markPaths();
    assert.equal((letters.match(/M/g) ?? []).length, 6, "two outlines and four counters");
    assert.equal((diamond.match(/M/g) ?? []).length, 1);
    assert.doesNotMatch(letters + diamond, /NaN|undefined/);
  });
});

describe("the lockups", () => {
  for (const variant of Object.keys(LOCKUP_SIZES)) {
    test(`${variant}: the mark sits inside the drawing, and the file is outlines, not type`, () => {
      const l = lockup(variant);
      const [vx, vy, vw, vh] = l.viewBox;
      const [mx, my, mw, mh] = l.markBox;
      assert.ok(mx >= vx - 0.01 && my >= vy - 0.01 && mx + mw <= vx + vw + 0.01 && my + mh <= vy + vh + 0.01);
      const svg = svgMarkup(variant);
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
      assert.doesNotMatch(svg, /<text|<image|font-family|NaN|undefined/);
      assert.match(svg, /data-part="letters"/);
      assert.match(svg, /data-part="diamond"/);
    });
  }

  test("Torch appears only in the diamond, and the single-colour file has none", () => {
    for (const variant of ["primary", "horizontal", "stacked", "icon", "tile"]) {
      const torch = lockup(variant).parts.filter((p) => p.role === "torch");
      assert.deepEqual(torch.map((p) => p.part), ["diamond"], variant);
    }
    assert.equal(lockup("mono").parts.some((p) => p.role !== "ink"), false);
    assert.doesNotMatch(svgMarkup("mono"), /#FF5B04/i);
  });

  test("the wordmark spells BandB and TIRE sits under it only where the lockup has room", () => {
    const glyphs = (variant) => lockup(variant).parts.filter((p) => !p.part).length;
    assert.equal(glyphs("horizontal"), 5);
    assert.equal(glyphs("primary"), 9);
    assert.equal(glyphs("stacked"), 9);
  });
});

const kit = await import(pathToFileURL(path.join(root, "scripts/brand-kit.mjs")).href);

describe("the files written from the geometry", () => {
  const stale = "is stale: run npm run brand";

  test("public/ and brand-kit/svg/ carry the current logo", () => {
    for (const [name, svg] of Object.entries(kit.logoFiles())) {
      assert.equal(readFileSync(path.join(root, "public", name), "utf8"), svg, `public/${name} ${stale}`);
      assert.equal(readFileSync(path.join(root, "brand-kit/svg", name), "utf8"), svg, `brand-kit/svg/${name} ${stale}`);
    }
  });

  test("the favicon is the tile", () => {
    assert.equal(readFileSync(path.join(root, "src/app/icon.svg"), "utf8"), svgMarkup("tile", { ink: "#E8EDF2", title: null }), `src/app/icon.svg ${stale}`);
  });

  test("the portable kit ships the same code the site runs", () => {
    for (const name of ["mark.js", "bandb-logo.js"]) {
      assert.equal(
        readFileSync(path.join(root, "brand-kit", name), "utf8"),
        readFileSync(path.join(root, "src/lib/brand", name), "utf8"),
        `brand-kit/${name} ${stale}`,
      );
    }
    assert.equal(readFileSync(path.join(root, "brand-kit/index.html"), "utf8"), kit.kitPage(), `brand-kit/index.html ${stale}`);
  });

  test("the element is safe to import where there is no DOM", async () => {
    const mod = await import("../bandb-logo.js");
    assert.equal(typeof mod.defineBandBLogo, "function");
    assert.doesNotThrow(() => mod.defineBandBLogo());
  });
});
