# Handoff: Fahrenheit Tire — Brand Foundation & Hero Tire Render

## Overview

Part 1 of the Fahrenheit Tire brand and advertising kit. Two deliverables:

1. **Brand foundation board** — the locked design system: colour palette with usage rules, type scale, spacing scale, edge/surface treatment, and the full button system (primary / secondary / ghost × default / hover / disabled). Plus the logo system (primary, horizontal, stacked, icon-only, single-colour).
2. **Hero tire render** — a real-time 3D tire (225/65R17) modelled in three.js: modelled tread blocks, cut sipes, moulded sidewall relief, machined aluminium wheel. Three interchangeable tread programmes. Exportable to OBJ+MTL or GLB.

Business context: Fahrenheit Tire — tire retail, installation and seasonal tire storage, Markham / Greater Toronto Area, established 2007. Positioning line: **"Order online. We install. We store. We swap every season."** Brand personality: competent, direct, mechanical, honest. Dark-first, trade-craft, not dealership polish.

---

## About the Design Files

**The files in this bundle are design references created in HTML.** They are prototypes that show the intended look, measurements and behaviour — not production code to copy directly.

The task is to **recreate these designs in the target codebase's existing environment** (React, Next.js, Vue, Astro, SwiftUI, native — whatever the project uses), following that codebase's established patterns, component conventions and styling approach. If no environment exists yet, choose the framework most appropriate for the project and implement there.

Two exceptions worth calling out, because they are genuinely reusable as-is:

- **`tire-model.js`** is plain ES-module three.js with no framework dependency. It exports `buildTire(THREE, opts)` and `studioEnvironment(THREE, renderer)`. This file **should be reused directly**, not reimplemented. Port only the mounting code around it.
- **`three-d-stage.js`** is a self-registering web component (`<three-d-stage>`) that owns the renderer, lighting rig, orbit controls, camera framing and OBJ/GLB export toolbar. It works in any framework that can render a custom element. Reuse it, or lift its lighting values (documented below) into the project's own three.js setup.

### File format note

`Fahrenheit Tire - Brand Foundation.dc.html` is a "Design Component" — a single HTML file whose markup lives inside an `<x-dc>` element and whose logic is a `class Component extends DCLogic`, hydrated by `support.js` (included in this bundle). To view it, open it in a browser with `support.js` alongside it. **Do not port the DC wrapper.** Read it for markup structure, inline style values and copy; rebuild the sections as ordinary components.

---

## Fidelity

**High fidelity (hifi).** Every colour, font size, letter-spacing, line-height, padding value and clip-path in the board is final and approved. Recreate the UI to these exact values. The palette and type stack are already in production on the existing website; nothing here should be re-derived or "improved".

The one soft area: the board is a *specimen sheet*, so its own page layout (the numbered section headers, the swatch grid, the spec-row table) is documentation, not product UI. The **button system, edge treatment, type scale and palette** are the parts that must be implemented as reusable primitives in the codebase.

---

## Screens / Views

### 1. Brand Foundation Board

**File:** `Fahrenheit Tire - Brand Foundation.dc.html`
**Purpose:** Reference document. A designer or developer opens it to look up an exact value.
**Layout:** Single scrolling page on `#0C0F12`. Fixed-height 45px top status bar with a 1px `#2A323B` bottom border. Content column: `max-width: 1400px`, `margin: 0 auto`, `padding: 0 40px`. Sections separated by `margin-bottom: 80px`.

**Section header pattern** (repeated 7×):
- Top border `1px solid #2A323B`, `padding-top: 16px`
- Two-column grid: `52px minmax(0,1fr)`, `gap: 18px`
- Left: section number, JetBrains Mono 12px, `letter-spacing: 0.08em`, colour `#FF5B04`, `padding-top: 7px`
- Right: `<h2>` Archivo 800, 30px, `letter-spacing: -0.03em`, uppercase, `line-height: 1` — then a description paragraph, Barlow 15px / 1.55, `#8A99A8`, `max-width: 64ch`

**Page header:** grid `minmax(0,1.55fr) minmax(240px,1fr)`, `gap: 48px`, `align-items: end`, `padding: 72px 0 64px`. Eyebrow in JetBrains Mono 12px / `0.2em` / uppercase / `#FF5B04`. H1 Archivo 900 at `clamp(44px, 7vw, 92px)`, `line-height: 0.88`, `letter-spacing: -0.035em`, uppercase. Positioning line below in Archivo 700 at `clamp(18px, 2vw, 26px)`, `max-width: 22ch`.

**Sections, in order:**

| # | Section | Contents |
|---|---------|----------|
| 01 | Colour palette | 9 swatch cards — 104px colour block + name / hex / usage note |
| 02 | Type scale | 8 spec rows — label column `minmax(150px,190px)` + live specimen |
| 03 | Spacing & grid | 10-step scale with orange bar visualisation + applied-usage table |
| 04 | Edge & surface | 4 cards — chamfer 8, chamfer 14, hairline rules, surface stack |
| 05 | Button system | 3×3 matrix — primary / secondary / ghost × default / hover / disabled |
| 06 | Hero tire reference | Live 520px iframe of `hero-tire.html?embed=1` + camera / light / material notes |
| 07 | Logo system | 6 cards — primary, horizontal, stacked, icon-only, single-colour, rules |

All card grids are `display: flex; flex-wrap: wrap; gap: 1px` on a `#2A323B` background with a `1px solid #2A323B` border — the 1px gap *is* the divider line. Cards use `flex: 1 1 <basis>; min-width: 0`. Bases used: 208px (swatches), 230–300px (edge cards), 320px (logo cards), 460px (primary lockup card).

### 2. Hero Tire Render

**File:** `hero-tire.html` (+ `tire-model.js`, `three-d-stage.js`)
**Purpose:** The canonical tire asset. Every tire in every downstream asset is this object, on this lighting set, at this angle.
**Layout:** `display: grid; grid-template-rows: auto 1fr auto` — header, stage, footer.
- Header: lockup (Archivo 900, 20px, `-0.03em`, uppercase, with `°` in `#FF5B04`) + kicker + right-aligned status. `padding: 20px 28px`, `border-bottom: 1px solid #2A323B`.
- Stage: `<three-d-stage background="#0C0F12">`, `min-height: 330px`.
- Footer: spec chips + pattern switcher. Chips are JetBrains Mono 12px, `#8A99A8` label / `#E8EDF2` value, `1px solid #2A323B`, `padding: 6px 10px`.
- Pattern buttons: JetBrains Mono 12px, `0.08em`, uppercase, `#14181D` on `1px solid #2A323B`, chamfer 8. Active state: `#FF5B04` fill, `#0C0F12` text, weight 700.

**`?embed=1`** hides header and footer and collapses the grid to a single row — this is the mode the brand board iframes.
**`?p=winter|touring|allterrain`** selects the tread programme on load.

---

## Interactions & Behavior

### Buttons (all three variants)
- Height **48px** (small variant 38px), `padding: 0 24px`, `gap: 12px` to an optional 20px icon slot
- Archivo 800, **14px** (small 12px), `letter-spacing: 0.06em`, uppercase, `white-space: nowrap`
- Chamfer: `clip-path: polygon(0 0, calc(100% - 9px) 0, 100% 9px, 100% 100%, 9px 100%, 0 calc(100% - 9px))` — top-right and bottom-left only, always those two corners
- **Primary:** `#FF5B04` fill / `#0C0F12` text → hover `#D94A00` → disabled `#2A323B` fill / `#8A99A8` text
- **Secondary:** `#0C0F12` fill / `#E8EDF2` text / 1px `#2A323B` border → hover border `#8A99A8` + fill `#14181D` → disabled border `#1B2027` / text `#5A6570`. Border is implemented as a 1px outer wrapper with a 10px chamfer holding a 9px-chamfered inner — a plain `border` cannot follow a clip-path.
- **Ghost:** transparent / `#8A99A8` text, `padding: 0 16px` → hover `#14181D` fill + `#E8EDF2` text → disabled text `#3A434C`
- **Focus:** 2px `#FF5B04` ring at 2px offset. No glow, ever.
- **Loading:** label stays, append a 3-dot monospace ellipsis. Do not swap in a spinner.
- One primary button per view. Non-negotiable.

### Tire stage
- Drag to orbit, wheel to zoom, right-drag to pan (OrbitControls)
- Pattern buttons rebuild the geometry and re-apply the locked camera; `aria-pressed` tracks the active one
- "Hero angle" button snaps the camera back to the locked framing
- Toolbar (owned by `three-d-stage.js`) downloads the current object as OBJ+MTL or GLB
- A watchdog re-arms `renderer.setAnimationLoop` every 400ms — `requestAnimationFrame` is suspended while the page is offscreen in an iframe, which otherwise leaves a blank canvas. Keep this behaviour if the render is ever embedded.

### Responsive
Everything on the board reflows: `flex-wrap` on every card grid, `minmax(0,1fr)` grid tracks, `clamp()` on display type. No fixed widths anywhere except the 1400px max measure. Page gutter 48px desktop / 16px mobile.

---

## State Management

Minimal. The board has three props (rendered as a tweak panel in the design tool — implement as component props or omit):

| Prop | Type | Default | Effect |
|------|------|---------|--------|
| `treadPattern` | `'winter' \| 'touring' \| 'allterrain'` | `'winter'` | Which programme the embedded hero render loads |
| `heroInteractive` | `boolean` | `true` | Renders the live iframe vs. an empty stage well |
| `showSpecs` | `boolean` | `true` | Shows/hides the descriptive paragraph under each section header |

The tire page holds one state variable: the active pattern key. Rebuilding disposes the previous geometry (`o.geometry.dispose()` on every mesh) before constructing the new one — keep this, the tread is ~100k triangles per programme.

No data fetching.

---

## Design Tokens

### Colour

| Token | Hex | Usage |
|-------|-----|-------|
| Void | `#0C0F12` | Primary background, near-black with a blue cast. Every layout starts here. |
| Panel | `#14181D` | Raised surfaces: cards, price blocks, nav bars, form fields |
| Panel 2 | `#1B2027` | Secondary surfaces: table stripes, inset wells, hovered rows |
| Edge | `#2A323B` | 1px borders and dividers. Also the disabled fill. |
| Torch Orange | `#FF5B04` | **Signature.** Primary CTAs, active states, the mark, one accent rule per view. Cap at ~5% of any layout. |
| Torch Dark | `#D94A00` | Hover / pressed only. Never a resting fill. |
| Steel | `#8A99A8` | Secondary text, labels, captions. Passes 4.5:1 on Void and Panel. |
| Chrome | `#E8EDF2` | Primary text on dark. Also the light ground for invoices and print. |
| Confirm | `#4ADE80` | In-stock, booked, paid. Success only — never a brand colour. |

Two additional values appear only in disabled states: `#5A6570` (secondary disabled text) and `#3A434C` (ghost disabled text).

The brand is **dark-first**. Light layouts are the exception, used only where the medium demands it: invoices, print documents, email.

### Typography

Three families, all Google Fonts:

```
Archivo      400 600 700 800 900   — display & headings
Barlow       400 500 600           — body
JetBrains Mono 400 500 700         — technical specs, sizes, prices, labels
```

```html
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@400;600;700;800;900&family=Barlow:wght@400;500;600&family=JetBrains+Mono:wght@400;500;700&display=swap" rel="stylesheet">
```

| Role | Family | Size / Line | Weight | Tracking | Case |
|------|--------|-------------|--------|----------|------|
| Display XL | Archivo | 92 / 88 (`clamp(44px,7vw,92px)`) | 900 | −0.035em | UPPER |
| Display L | Archivo | 60 / 58 | 900 | −0.03em | UPPER |
| Heading | Archivo | 28 / 32 | 800 | −0.02em | UPPER |
| Subhead | Archivo | 20 / 26 | 600 | −0.01em | Sentence |
| Body | Barlow | 16 / 26 | 400 | 0 | Sentence, 68ch max |
| Small | Barlow | 14 / 21 | 500 | 0 | Sentence |
| Mono spec | JetBrains Mono | 16 / 22 | 500 | +0.01em | As typed |
| Mono label | JetBrains Mono | 11 / 14 | 500 | +0.18em | UPPER |

**Monospace is a motif, not a fallback.** Every tire size, load/speed index, part number, price, order reference and storage bay number renders in JetBrains Mono. `225/65R17 102H` is never set in Barlow.

Section H2 on the board is Archivo 800 / 30px / −0.03em / uppercase. Body copy carries `text-wrap: pretty`.

### Spacing

4px base unit. Nothing sits on a half step.

```
s-1   4px      s-6   32px
s-2   8px      s-7   48px
s-3   12px     s-8   64px
s-4   16px     s-9   96px
s-5   24px     s-10  128px
```

| Applied | Value |
|---------|-------|
| Inside a button, left/right | s-5 (24px) |
| Inside a card | s-5 / s-6 |
| Between cards in a grid | s-4 |
| Label to the value it names | s-2 |
| Section to section | s-9 |
| Page gutter, desktop / mobile | s-7 / s-4 |

**Grid:** 12 columns, 24px gutters, 1400px max measure. Ads and social assets keep the same 4px unit and drop to a 6-column split.

### Edge & surface

**No border radius anywhere in the system.** The corner treatment is a chamfer — a clipped corner, like a machined part — cut on the **top-right and bottom-left only**.

```css
/* Chamfer 8 — buttons, chips, inputs, badges */
clip-path: polygon(0 0, calc(100% - 8px) 0, 100% 8px, 100% 100%, 8px 100%, 0 calc(100% - 8px));

/* Chamfer 14 — product cards, panels, modals */
clip-path: polygon(0 0, calc(100% - 14px) 0, 100% 14px, 100% 100%, 14px 100%, 0 calc(100% - 14px));
```

Buttons use 9px (10px on the outer border wrapper). Small buttons use 7px.

**Rules:** 1px `#2A323B` (structural) · 1px `#8A99A8` at 45% opacity (soft) · 2px `#FF5B04`, maximum 64px long (accent — one per view).

**Surface stack:** Void → Panel → Panel 2, differentiated by value alone. **No shadows and no glows anywhere in the system.** Depth comes from the hairline and the value step.

---

## The Tire Model — implementation reference

### API

```js
import { buildTire, studioEnvironment, patternMeta } from './tire-model.js';

const env  = studioEnvironment(THREE, renderer);          // PMREM studio probe
const tire = buildTire(THREE, { pattern: 'winter', envMap: env });
scene.add(tire);
```

`buildTire` returns a `THREE.Group` named `fahrenheit_225-65R17_<pattern>`, standing upright, tread resting on y=0, in real-world metres. Every mesh and material is named for clean OBJ/GLB export (`tire_carcass`, `tread_blocks`, `rim_barrel`, `spokes`, `hub`, `lug_nut_1…5`, `lug_recess_1…5`, `centre_cap`, `brake_rotor`).

### Locked camera — use this on every asset

```
45° off the wheel axis · tilted down 12° · distance 1.30 · fov 34
target = geometric centre of the tire
```

Three-quarter view. Outboard wheel face and tread shoulder both readable in one frame. `hero-tire.html` has this as `heroAngle()` — copy it verbatim.

### Locked lighting — use this on every asset

Defined in `three-d-stage.js`. So the whole kit reads as shot on one set:

| Light | Colour | Intensity | Position |
|-------|--------|-----------|----------|
| Hemisphere | `0x30404e` / `0x0c0f12` | 0.30 | — |
| Key (warm, casts shadow) | `0xfff1e0` | 2.7 | `(-4.2, 9.2, 3.2)` |
| Rim (cool, behind-right) | `0xa9d4ff` | 4.4 | `(6.0, 1.5, -5.2)` |
| Under-fill | `0x1d2630` | 0.6 | `(1, -4, 2)` |

Renderer: `ACESFilmicToneMapping`, `toneMappingExposure = 1.15`, `PCFSoftShadowMap`, key shadow map 4096², `shadow.radius = 6`. Contact shadow is a `ShadowMaterial` ground plane at `opacity: 0.34`.

`studioEnvironment()` builds a matching PMREM probe from emissive boxes — the aluminium needs something to reflect. Key softbox upper-left, cool panel behind-right, faint frontal fill, floor bounce.

### Geometry

Real dimensions: 17" bead seat (`RIM_R = 0.2159`), overall radius `0.362`, section half-width `0.1125` (225mm), tread depth `0.0110`, moulded tread half-width `0.0915`. Crown drops 8.5mm toward the shoulder on a 2.6 power curve, so the tread rounds off rather than meeting the sidewall at a hard edge.

Carcass is a `LatheGeometry` from a hand-authored profile (crown → shoulder curve → sidewall → bead). Tread blocks are individually extruded `Shape`s with 1.3mm bevels, placed on a basis matrix per pitch — so blocks have genuine depth, chamfered edges and shadowed grooves, and sipes are real cut gaps rather than painted stripes.

Sidewall detail is a 4096×1024 procedural canvas driving `bumpMap` (scale 3.0) + `roughnessMap`: radial moulding ribs, tread-face grain, and raised lettering — `FAHRENHEIT` in Archivo 900, `225/65R17  102H` in JetBrains Mono, and `<programme code>  M+S  TUBELESS`. The roughness map is matte everywhere except a soft specular band across the sidewall shoulder. The outboard face is mirrored on both axes so lettering reads correctly from either side.

### Three tread programmes

| Key | Label / code | Character |
|-----|-------------|-----------|
| `winter` | WINTER · TORCH W-1 | 40 pitches, dense siping (3–4 slabs per block), directional V at ±13°/±23°, wide 13.5mm circumferential gaps, aggressive block edges |
| `touring` | ALL-SEASON TOURING · TORCH A-3 | 44 pitches, 5 symmetric circumferential ribs, no skew, tight 3mm gaps — quiet and refined |
| `allterrain` | ALL-TERRAIN · TORCH X-2 | 26 pitches, 3 chunky staggered rows, 23mm voids, reinforced shoulder lugs |

Adding a fourth programme = one entry in the `PATTERNS` object in `tire-model.js`. No other change.

### Material notes (for anyone re-authoring the shaders)

Rubber reads as very dark grey-brown (`0x252220`), **never pure black**, roughness 0.93, metalness 0, with a specular sheen on the sidewall shoulder **only** — never glossy plastic. Aluminium is `0x848c93`, roughness 0.40, metalness 0.88, anisotropy 0.7 with a brushed roughness map on the barrel. Lug recesses use a darker `shadow_recess` material so dust reads as real. No manufacturer names or logos are used anywhere — `FAHRENHEIT` and the `TORCH` programme codes are the only marks.

---

## Assets

- **Fonts:** Archivo, Barlow, JetBrains Mono — Google Fonts, loaded by `<link>`. Self-host for production.
- **Logo:** inline SVG only, `viewBox="0 0 96 96"`. No raster files. The mark is a chamfered plate (`M14 3 H82 L93 14 V82 L82 93 H14 L3 82 V14 Z`, stroke `#E8EDF2`, width 4.5–7 depending on size) with an F cut into it and one Torch-orange terminal on the upper arm. Extract the SVG from section 07 of the board and save as `logo-*.svg` in the project.
- **Tire:** procedural, no texture files. All maps are generated on the client from canvas at runtime. Zero asset weight.
- **Photography:** none. There are no photographic assets in this kit yet.

### Logo variants and rules

| Variant | Composition |
|---------|-------------|
| Primary lockup | 60px mark + wordmark left-aligned beside it (Archivo 900 / 33px / −0.035em, `°` in Torch) over `TIRE` in Mono 12px / `0.42em` |
| Horizontal | 44px mark + `FAHRENHEIT° TIRE` on one line, Archivo 900 / 26px |
| Stacked | 72px mark centred over the wordmark, `TIRE` beneath |
| Icon only | 64 / 40 / 24px, plus a Torch-filled app tile (chamfer 9) and a circular social avatar |
| Single colour | Chrome on Void · Void on Chrome · Torch — orange terminal dropped, plate stroke thickened to 6px |

- Clear space on all sides equals the height of the F's stem
- Never on a photograph without a Void panel behind it
- Never stretched, outlined, rotated or given a shadow
- The degree mark is part of the wordmark. Never dropped, always Torch.
- Minimums: 120px wide horizontal, 24px icon on screen, 12mm icon in print
- Below 24px the plate stroke thickens and the F loses its orange terminal

---

## Files

| File | What it is |
|------|-----------|
| `Fahrenheit Tire - Brand Foundation.dc.html` | The brand foundation board. Read for exact values, copy and markup structure. |
| `hero-tire.html` | The hero tire page: three.js mount, locked camera, pattern switcher, embed mode. |
| `tire-model.js` | **Reuse directly.** Procedural tire + wheel geometry, materials, three tread programmes, studio environment probe. Framework-agnostic ES module. |
| `three-d-stage.js` | **Reuse directly.** `<three-d-stage>` web component: renderer, locked lighting rig, orbit controls, auto-framing, OBJ/GLB export toolbar. |
| `support.js` | Runtime needed to open the `.dc.html` board in a browser. Not for production. |

### Running the bundle locally

The HTML files use ES modules and `fetch`, so `file://` will not work. From the unzipped folder:

```bash
python3 -m http.server 8000
# then open:
#   http://localhost:8000/hero-tire.html
#   http://localhost:8000/Fahrenheit%20Tire%20-%20Brand%20Foundation.dc.html
```

Requires network access for the Google Fonts and the pinned three.js CDN modules (`three@0.184.0`, with SRI hashes in the import map in `hero-tire.html` — keep the version pin and the hashes).

---

## Suggested implementation order

1. Tokens first — colours, type scale, spacing, the two chamfer clip-paths — as whatever the codebase uses (CSS custom properties, Tailwind theme, design-token file)
2. The `Button` primitive with all three variants and all states, including the wrapper trick for the chamfered secondary border
3. Surface primitives — `Panel`, `Card` (chamfer 14), hairline `Rule`, `Chip`, `SpecBadge` (mono)
4. Mount the tire: copy `tire-model.js` and `three-d-stage.js` verbatim, wrap in a component, apply the locked camera and lighting values
5. Rebuild the board itself last, if at all — it is documentation, and a Storybook / token page in the codebase's own tooling may serve better

## Do not change

The palette hexes, the three font families, the −0.03em display tracking, the monospace-for-specs rule, the chamfer-not-radius rule, the two-corner chamfer orientation, the no-shadows rule, the 5% cap on Torch Orange, and the locked tire camera + lighting values. These are approved and already in production.
