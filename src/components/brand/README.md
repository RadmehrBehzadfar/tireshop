# BandB — logo system

The mark is a **B and the same B turned over**, facing each other across a slot.
Where their waist notches meet they open a square pocket, and the Torch diamond
sits in it: the diamond is the "and". Built like a machined part: straight bars
and 45° cuts, no curves.

Turn the pair half a revolution about the slot and each letter lands where the
other was, seen from behind, which is the other letter. The mark is the same
every 180°. The interactive logo is built on that: it can be spun like a wheel
on a balancer and always comes to rest on the logo.

## One geometry, everything drawn from it

| File | What it is |
|------|-----------|
| `src/lib/brand/mark.js` | **The source.** The mark's construction (`UNITS`), its polygons, the outlined wordmark, every lockup and `svgMarkup()`. Plain JS, no DOM, no imports, so it runs on the server, in the browser, in scripts and on other websites. Types in `mark.d.ts`. |
| `src/lib/brand/bandb-logo.js` | The `<bandb-logo>` custom element: the mark as a solid you can handle. Canvas 2D, no dependencies. |
| `src/components/brand/Logo.tsx` | The static logo as a React component. Use it wherever the logo is just shown. |
| `src/components/brand/InteractiveLogo.tsx` | `<bandb-logo>` around `<Logo>`: the static logo is server-rendered and stays for no-JS and reduced motion. |
| `scripts/brand-kit.mjs` | `npm run brand` writes everything below from the geometry. |
| `public/logo-*.svg` | Files for anything outside the app: print and sign vendors, email, partner pages. |
| `src/app/icon.svg`, `favicon.ico`, `apple-icon.png` | The tile, as the favicon and home-screen icon. |
| `brand-kit/` | The portable logo for another website. See `brand-kit/README.md`. |

Change the logo in `mark.js`, then run `npm run brand`. The test in
`src/lib/brand/__tests__/mark.test.mjs` fails while any written file is stale,
and holds the geometry to its promises: exact mirror symmetry, the half-turn
identity, metal left round every counter, and the diamond's clearance.

## Lockups

| Variant | Native mark height | Use |
|---------|-------------------|-----|
| `horizontal` | 44 | Mark beside **BandB** on one line. The site header, email, receipts. |
| `primary` | 60 | Mark beside **BandB** over `TIRE` in mono. Documents, the shop sign, the van. |
| `stacked` | 72 | Mark over **BandB** over `TIRE`. Social, window vinyl, workwear. |
| `icon` | 96 | The mark alone. |
| `mono` | 96 | The mark in one colour, diamond included. Embroidery, vinyl, stamps. |
| `tile` | 96 (tile) | The mark on a Void plate with the UI chamfer. Favicon, app icon, avatar. |

```tsx
import { Logo } from "@/components/brand/Logo";
import { InteractiveLogo } from "@/components/brand/InteractiveLogo";

<Logo variant="horizontal" size={26} title={null} />          // size = mark height in px
<Logo variant="primary" size={44} light />                     // on a light ground: TIRE goes to the ink
<InteractiveLogo variant="horizontal" size={26} behavior="hover" title={null} />  // the header
<InteractiveLogo variant="mark" size={200} behavior="play" intro />               // the brand page
```

`public/` carries each colour lockup twice: `logo-<variant>.svg` (Chrome letters,
for dark grounds) and `logo-<variant>-light.svg` (Void letters and `TIRE`, for
light ones), plus `logo-mono.svg` (`currentColor`) and `logo-tile.svg`.

## Colour

Chrome letters on dark, Void letters on light, the diamond always Torch, `TIRE`
Steel on dark. Nothing else. The component takes `currentColor` for the letters.

## The interactive logo

- **play** (the brand page): drag to spin; flick and it coasts, slows and is
  caught by the next face; tap to turn it over (one half turn); tap the diamond
  and it turns a quarter, like a nut nipped up; it leans toward the pointer and
  the light moves across it. Keyboard: Enter or Space turns it over, the arrow
  keys choose the direction, Escape squares it up.
- **hover** (the header): one half turn when the pointer arrives. A tap is left
  to the link around it.
- Lit by the brand's studio set (the warm key, cool rim and ambient of
  `src/lib/tire/camera.ts`), so the logo and the tire look shot on one set.
- Nothing runs while it is at rest. With reduced motion asked for, or no
  JavaScript, it is the static logo.

## Clear space and minimum sizes

- **Clear space:** half the mark's height on every side.
- **Mark on screen:** 16px tall. **In print:** 8mm.
- **Horizontal lockup:** 120px wide.
- **Primary and stacked:** no smaller than 40px of mark, where `TIRE` reaches 8px.
  Below that, use `horizontal`.

## Never

- Stretched, outlined, rotated in 2D, re-coloured, or given a shadow or a glow.
- The wordmark rebuilt in live type: the files are outlines (Archivo 900 and
  JetBrains Mono 500, taken from the site's own font files; Archivo kerns no pair
  in "BandB", checked against Chromium's shaping).
- The diamond dropped from a colour logo, or in any colour but Torch.

## For print, sign and cut vendors

Every file is outlines and filled shapes: no fonts, no strokes to expand, no
rasters, no filters. `logo-mono.svg` is the single-colour file for embroidery and
vinyl; it uses `currentColor`, so set the colour at placement.
