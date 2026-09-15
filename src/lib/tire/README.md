# The tire viewer

The canonical Fahrenheit asset: a procedural 225/65R17 tire and machined
aluminium wheel, lit on one studio set, framed at one angle. Every tire in every
downstream asset — hero render, product card, ad, social still — is this object.

Source of truth for everything below: `designPrototype/README.md`.

```tsx
import { TireViewer } from "@/components/tire/TireViewer";

<TireViewer pattern="winter" height={520} />;
```

## Files

| File | Owner | Status |
|------|-------|--------|
| `tire-model.js` | design bundle | Geometry. **Do not reimplement.** See below. |
| `tire-model.d.ts` | this stream | Types for the above. The `.js` carries none. |
| `three-d-stage.js` | design bundle, ported | The renderer, the lighting rig, the export toolbar. |
| `camera.ts` | this stream | The locked camera + lighting as named constants. |
| `spec.ts`, `specs/` | bake-pipeline stream | Not part of the viewer. |
| `../../components/tire/TireViewer.tsx` | this stream | The React mount. |

## What may not change

The palette, the camera and the lighting are approved and in production
(`designPrototype/README.md`, "Do not change").

**The camera.** 45° off the wheel axis, tilted down 12°, distance 1.30, fov 34,
target at the geometric centre of the tire. `HERO_CAMERA` and `applyHeroAngle`
in `camera.ts`, copied from `heroAngle()` in `hero-tire.html`. Three-quarter
view: outboard wheel face and tread shoulder both readable in one frame.

**The lighting.** Hemisphere `0x30404e`/`0x0c0f12` @ 0.30 · warm key `0xfff1e0`
@ 2.7 at (-4.2, 9.2, 3.2), casting a 4096² shadow at radius 6 · cool rim
`0xa9d4ff` @ 4.4 at (6.0, 1.5, -5.2) · under-fill `0x1d2630` @ 0.6 at (1, -4, 2).
ACES Filmic at exposure 1.15, PCF soft shadows, a `ShadowMaterial` ground plane
at opacity 0.34.

These values exist twice on purpose: as literals inside `three-d-stage.js`, and
as `STUDIO_LIGHTS` / `RENDERER_SETTINGS` / `GROUND_SHADOW` in `camera.ts`. The
stage stays plain browser JavaScript so it can be dropped into a static page
without a TypeScript build — the same file the design bundle ships. **Change one
and you must change the other.** Everything that is not the stage imports from
`camera.ts`.

**The geometry.** `tire-model.js` is ~470 lines of procedural geometry: a
`LatheGeometry` carcass off a hand-authored profile, individually extruded and
bevelled tread blocks with real cut sipes, a 4096×1024 procedural sidewall bump +
roughness canvas, and a machined aluminium wheel. Adding a fourth tread
programme is one entry in the `PATTERNS` object and nothing else.

## What the bundler changes

The design bundle resolves three.js through an HTML `<script type="importmap">`.
There is no import map inside Turbopack, so the addon specifiers were rewritten
to real package paths:

```
three/addons/controls/OrbitControls.js  ->  three/examples/jsm/controls/OrbitControls.js
three/addons/exporters/OBJExporter.js   ->  three/examples/jsm/exporters/OBJExporter.js
three/addons/exporters/GLTFExporter.js  ->  three/examples/jsm/exporters/GLTFExporter.js
```

Bare `three` resolves from `node_modules` unchanged. Keep the version pinned to
0.184.0: the bundle's SRI hashes are for that build.

## Server rendering

The stage touches `window`, `document`, `customElements` and WebGL, and
registers a custom element at import time. `TireViewer.tsx` never imports it at
module scope — both `three-d-stage.js` and `tire-model.js` are pulled in with
`await import()` inside the mount effect, so the server executes neither, and
the Void placeholder holds the exact final box until the canvas is live.

The one safe exception: `patternMeta`, `patternKeys` and `referenceDims` are
plain data with no browser API at module scope, so a server component may import
them to label a pattern switcher without dragging three.js into the bundle.

## Two behaviours worth keeping

**The watchdog.** `requestAnimationFrame` is suspended while the canvas is
offscreen and does not always resume on its own, which leaves a blank canvas.
`TireViewer` re-arms `renderer.setAnimationLoop` every `WATCHDOG_INTERVAL_MS`
(400ms) whenever `renderer.info.render.frame` has not moved, and drives one
frame directly. Clear the interval on unmount.

**Disposal.** A build is ~100k tread triangles plus two 4096×1024 canvas maps.
`stage.setObject()` deliberately does not free the object it replaces —
`TireViewer` does, disposing geometry, materials and every texture on them. The
one texture it must *not* free per build is the PMREM environment probe, which
is shared across builds and released once, on unmount, along with the renderer.

## Deviations from the design bundle

`three-d-stage.js`, against `designPrototype/three-d-stage.js`:

- Addon import paths rewritten (above).
- An ES module with named exports instead of an IIFE; `defineThreeDStage()` is
  idempotent and guarded by `customElements.get`, because React re-invokes
  effects in development and an element name can only be claimed once.
- The `notifyExport()` `postMessage` to `window.parent` is gone — it was the
  design tool's telemetry.
- `:host` is `height: 100%` on a transparent ground instead of `100vh` on warm
  paper; the host element supplies the Void.
- The toolbar and the orbit hint wear brand values (mono, chamfer 8, Panel on
  Edge) instead of the starter's rounded white chrome. The focus ring sits on a
  wrapper element because `clip-path` on the button would crop an outline drawn
  outside its box. Shadow DOM cannot see the Tailwind theme, so those values are
  written out as hex — they are the tokens from `globals.css`, not new ones.
- The toolbar is hidden unless the `toolbar` attribute is set.
- Added: `dispose()` (one-way teardown of the WebGL context, controls, ground
  plane and resize observer), `setInteractive()`, `setAutoRotate()`,
  `setToolbarVisible()`, `snapshot()`. `exportObj()` / `exportGlb()` are now
  public; they were private behind the toolbar.
- Unchanged: the lighting rig, renderer settings, ground shadow, `setObject`
  auto-framing, `_nameParts` and the OBJ/MTL writer.

`TireViewer.tsx`, against the mount script in `hero-tire.html`:

- Disposal covers materials and their canvas textures, not only geometry. The
  prototype disposed geometry alone, which leaks two 4096×1024 maps per switch.
- Order on a pattern change is build → `setObject` → dispose the old one, so the
  outgoing object stays renderable until the new one is in the scene. The
  prototype disposed first.
- `window.__mirror(on)`, which baked the frame into an `<img>`, is now
  `snapshot()` on the imperative handle and returns the data URL.
- The header, spec chips and pattern switcher are page chrome, not the viewer's.

`tire-model.js` was copied byte-for-byte from the bundle. It has since been
extended by the bake-pipeline stream with four optional `buildTire` options
(`dims`, `patternOverride`, `sidewall`, `name`) so it can render sizes other
than the reference. Omit them — as the viewer does — and the reference
dimensions are used by identity, every derived ratio is 1, and the build is the
one the bundle always produced. Anything beyond that is a change to approved
geometry and needs sign-off.
