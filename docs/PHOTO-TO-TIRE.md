# Photos to a tire on the website

You send three photos of a tire. You get back a 3D model and a picture of it,
ready to upload. Every tire in the catalogue comes back looking like it was shot
on the same day, in the same corner of the same shop, under the same lights —
because it was. That is the whole point.

This page tells you how to shoot the photos and what to do with what comes back.
The technical half is at the bottom, for whoever runs the bake.

---

## What this is, and what it is not

It **is** a way to get one consistent, good-looking tire onto every product page
without a photographer, a lightbox, or a day of retouching.

It is **not** a scanner. Nothing measures your photos automatically. A person
looks at them and writes the tire down as numbers — how many blocks go round,
how many rows across, how wide the grooves are, which way the blocks lean, what
is moulded on the sidewall. Those numbers are the recipe. The computer then
builds a tire from the recipe.

So the result is an honest likeness of your tire, not a forensic copy of a
particular manufacturer's mould. That is deliberate, and it is also the only
version we are allowed to publish: no real manufacturer's name or logo goes on a
Fahrenheit tire. The sidewall says `FAHRENHEIT`, the size, and the Torch
programme code. Nothing else.

---

## The three photos

Any modern phone is fine. **No flash** on any of them — flash flattens the
tread and blows out the sidewall lettering, which are the two things being read.

Shoot outside in shade, or indoors near a window or under the shop's overhead
lights. Wipe the tire down first; dust reads as texture and ends up in the
model.

### 1. The tread, straight on

Stand over the tire and shoot straight down at the tread face, square on — not
at an angle. Fill the frame with tread, edge to edge, so the shoulder blocks on
both sides are just inside the picture.

What this photo is for: counting the blocks, the rows, and the grooves.

- Square on. If one side of the tread is further away than the other, the block
  count comes out wrong.
- Get the whole width in, both shoulders.
- Even light across the frame. One bright patch and one dark patch is the main
  thing that ruins this shot.

### 2. The sidewall, flat on

Lay the tire down, or stand it up and shoot straight at the side. Get the whole
circle in the frame. The lettering must be readable in the photo — if you cannot
read the size on your phone screen, neither can we.

What this photo is for: the moulded lettering, the ribs, and the grain of the
rubber.

- The whole wheel in frame, not a crop of one section.
- Sharp enough to read `225/65R17 102H` and the load and speed markings.
- Straight on, not at a slant.

### 3. The three-quarter, showing the shoulder

Stand off to one side, roughly halfway between the two shots above, so you can
see the tread and the sidewall in one picture — specifically the **shoulder**,
where the tread blocks turn over and meet the sidewall.

What this photo is for: how far the blocks wrap round the edge, and how sharp or
rounded that corner is.

- Both the tread face and the sidewall visible.
- The shoulder in the middle of the frame, in focus.

### Send these with the photos

Read them straight off the sidewall:

| | Example |
|---|---|
| Size | `225/65R17` |
| Load index and speed rating | `102H` |
| What we are calling it | Fahrenheit Winter |
| Season | Winter / All-season / All-terrain |

---

## What comes back

One folder per tire, named for its SKU:

```
public/tires/example-winter/
  model.glb        the 3D tire
  hero.png         the picture, at the standard angle
  manifest.json    the record of how it was made
```

**`hero.png`** is the one you will use most. It is a large, transparent PNG —
no background, so it drops onto any dark panel on the site and looks like it
belongs there. Use it on listing pages, in the cart, in emails, in ads.

**`model.glb`** is the tire itself, in 3D. Use it on the product page where a
customer can spin it. It is also the master: if we ever need a different angle,
a bigger picture or a print asset, it comes from here and nothing has to be
re-shot.

**`manifest.json`** is bookkeeping. It records the recipe, the exact camera and
lights used, and a fingerprint of each file. You never need to open it. It is
what lets anyone, later, rebuild the identical tire.

### Putting them on the site

The folder already lives under `public/`, so the files are live at:

```
/tires/example-winter/hero.png
/tires/example-winter/model.glb
```

Point the product record at those two paths. That is the whole job — there is no
upload step and nothing to resize.

---

## What the photos can and cannot give you

**Read off the photos and reproduced:**

- How many tread blocks go round the tire
- How many rows run across it, how wide each row is, and where it sits
- How wide the grooves between the blocks are
- Which way the blocks lean, and by how much
- Whether the rows are offset from one another
- How many sipes (the fine cuts) are in each block
- What is moulded on the sidewall, and roughly how the rubber's surface reads

**Not reproduced, on purpose:**

- A block-for-block copy of a specific manufacturer's mould
- Any manufacturer's name, logo or trade dress
- The exact wheel that happened to be in the photo — every tire is shown on the
  same Fahrenheit five-spoke

The tire that comes back is the right size, the right season, with the right
character of tread — dense and siped for winter, ribbed and quiet for touring,
chunky and open for all-terrain. Held up next to the real one it reads as the
same class of tire. It is not a photograph of that exact tire, and it should not
be described as one.

---

## Running a bake

Everything below is for whoever operates the pipeline.

### The recipe file

One JSON file per tire, in `src/lib/tire/specs/<sku>.json`. This is the thing a
person writes while looking at the three photos. `src/lib/tire/specs/example-winter.json`
is a working example.

```jsonc
{
  "sku": "example-winter",              // lowercase, hyphens; becomes the folder name
  "displayName": "Fahrenheit Winter — Torch W-1",

  "size": {
    "width": 225,                       // section width, mm
    "aspect": 65,                       // aspect ratio, %
    "rim": 17,                          // rim diameter, inches
    "loadIndex": "102",
    "speedRating": "H"
  },

  "tread": {
    "basePattern": "winter",            // winter | touring | allterrain
    "pitches": 40,                      // blocks around the circumference
    "gap": 0.0135,                      // groove between blocks, metres
    "rowUnits": "m",                    // "m", or "fraction" of the tread half-width
    "rows": [
      // one entry per row across the tread, shoulder to shoulder
      { "yc": -0.0715,                  // row centre, metres from the centreline
        "w": 0.0400,                    // row width, metres
        "lat": 2,                       // blocks side by side within the row
        "sipes": 3,                     // slabs per block; the cuts sit between them
        "skew": -13,                    // block lean, degrees
        "stagger": 0.42 },              // offset from the next row, fraction of a pitch
      { "yc": -0.0245, "w": 0.0330, "lat": 1, "sipes": 4, "skew": -23, "stagger": 0.10 },
      { "yc":  0.0245, "w": 0.0330, "lat": 1, "sipes": 4, "skew":  23, "stagger": 0.10 },
      { "yc":  0.0715, "w": 0.0400, "lat": 2, "sipes": 3, "skew":  13, "stagger": 0.42 }
    ]
  },

  "sidewall": {
    "brandText": "FAHRENHEIT",          // never a real manufacturer
    "programmeCode": "TORCH W-1",
    "extraMarks": ["M+S", "TUBELESS"]
  },

  // Optional. Paths under public/. Photos add surface grain and roughness —
  // they do not become the tread.
  "maps": {
    "treadPhoto": "tire-photos/example-winter/tread.jpg",
    "sidewallPhoto": "tire-photos/example-winter/sidewall.jpg"
  },

  "output": {
    "glb": true,
    "stills": [
      // The hero angle is locked. It is added back if you leave it out, and its
      // numbers come from src/lib/tire/camera.ts even if the file disagrees.
      { "name": "hero",     "azimuth": -45, "elevation": 12, "distance": 1.30, "fov": 34 },
      { "name": "shoulder", "azimuth": -72, "elevation":  8, "distance": 1.05, "fov": 30 }
    ]
  }
}
```

Authoring notes:

- **Read the row layout off photo 1.** Count grooves across the tread; each band
  between two grooves is a row. Count blocks around a quarter of the tire and
  multiply by four for `pitches`.
- **`rowUnits: "fraction"`** expresses `yc` and `w` as fractions of the tread
  half-width instead of metres, so one tread programme carries across every size
  without being re-measured. `gap` stays in metres either way.
- **The size drives the geometry.** A `245/40R19` is genuinely built as a
  `245/40R19` — bead seat, overall diameter, section width and wheel all follow
  from it. A `225/65R17` takes the model's own untouched constants, so it comes
  out identical to the reference hero render rather than to a re-derivation of it.
- The harness lints the spec and shows warnings: rows hanging over the shoulder,
  rows overlapping, a void wider than the pitch, a tread heavy enough to make an
  unpleasant download. Warnings are judgement calls, not errors — read them.

### By hand, in a browser

No extra tooling, and the renders are identical to the automated route.

```bash
npm run dev
# then open
#   http://localhost:3000/studio/bake?sku=example-winter
```

Spin the tire to check the tread against the photos, then press **Download GLB**
and **Download stills**. Move the files into `public/tires/<sku>/`. There will be
no `manifest.json` — that is the only difference.

`/studio/bake` with no `?sku=` lists the specs it can see. `?spec=<url-encoded
JSON>` bakes a spec inline without saving a file first.

### Automated

```bash
npm i -D playwright && npx playwright install chromium   # once
npm run dev                                              # in another terminal
node scripts/bake-tire.mjs --sku example-winter
```

It drives a real headless Chromium — a real browser rather than a Node canvas
stand-in, because the sidewall maps are drawn on a canvas and the render needs
genuine WebGL. It writes `public/tires/<sku>/`, deletes output the current spec
no longer produces, prints every warning, and stops with a non-zero exit if the
geometry did not accept the spec.

```
--sku <name>     spec at src/lib/tire/specs/<name>.json
--spec <path>    a spec JSON anywhere on disk
--port <n>       dev server port (default 3000)
--headed         watch the browser, when a bake looks wrong
--keep-stale     do not delete outputs the spec no longer produces
```

### How it stays reproducible

- The stills are always shot on the locked rig: azimuth −45°, elevation 12°,
  distance 1.30, fov 34, on the studio lighting from `src/lib/tire/camera.ts`.
  The preview camera you orbit is a different camera and can never reach a
  still.
- `Math.random` is seeded from a hash of the spec for the duration of the build,
  so the sidewall grain and the brushed aluminium come out the same every time.
- The manifest carries no timestamp. Two bakes of one spec produce two identical
  manifests — which is what makes the file hashes in it worth anything.
- Text rasterisation is the one thing that can still differ between machines.
  The driver pins font hinting and the colour profile, but a bake on Windows and
  a bake on Linux may differ by a pixel in the sidewall lettering. Bake a given
  tire on one machine.

### The output, precisely

| File | What it is |
|---|---|
| `model.glb` | Binary glTF. Bump maps are converted to normal maps for export — glTF has no bump map, and without the conversion the sidewall lettering would export dead flat. |
| `<name>.png` | 2048px square, transparent, sRGB. The contact shadow renders over the transparency, so it composites correctly on Void. |
| `manifest.json` | Spec, spec hash, derived dimensions, camera, lights, renderer settings, triangle count, per-file sha256, warnings. |

### When something looks wrong

| Symptom | Cause |
|---|---|
| Sidewall lettering is in the wrong typeface | The fonts were not registered for canvas use. The harness reports this as a warning; reload the page. |
| Blocks hang over the shoulder | A row's `yc` plus half its `w` exceeds the tread half-width. The lint warning names the row. |
| Everything is the reference 225/65R17 | `tire-model.js` was reverted to the pristine design-bundle copy and lost `opts.dims`. The harness says so and the driver exits non-zero. |
| The GLB is enormous | Too many pitches × rows × sipes. The lint warns past roughly 400k triangles; drop the pitch count or the lateral sub-blocks. |
| The still has a dark rectangle behind the tire | Something set a scene background. The stills must clear to alpha 0. |
