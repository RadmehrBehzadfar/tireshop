# Fahrenheit Tire — logo system

The mark is a chamfered plate with an F cut into it and one Torch-orange terminal
on the upper arm. It is a machined part, not a tire. The degree mark carries the
name. Geometry is reproduced verbatim from section 07 of the brand foundation
board (`designPrototype/Fahrenheit Tire - Brand Foundation.dc.html`); nothing
here was redrawn by eye.

## Files

| File | What it is |
|------|-----------|
| `src/components/brand/Logo.tsx` | The component. Inline SVG, all five variants, `currentColor`-aware. Use this everywhere inside the app. |
| `public/logo-primary.svg` | 60px mark + wordmark beside it, over `TIRE` in mono. Site header, shop signage, vehicle livery, invoices. |
| `public/logo-horizontal.svg` | 44px mark + `FAHRENHEIT° TIRE` on one line. Email headers, banner ads, receipt footers, storage tags. |
| `public/logo-stacked.svg` | 72px mark centred over the wordmark. Social posts, shop window, workwear back, sponsor boards. |
| `public/logo-icon.svg` | Mark only, `viewBox="0 0 96 96"`. Favicon, app icon, social avatar. |
| `public/logo-mono.svg` | Single colour, `currentColor`, no orange terminal, 6-unit plate. Embroidery and vinyl cutting. |

The `public/*.svg` files are for anything outside the app — a print vendor, an
email template, a sign shop, a supplier's partner page. Inside the app, use the
component: it inherits `currentColor` and never fetches a second file.

## Using the component

```tsx
import { Logo } from "@/components/brand/Logo";

<Logo variant="horizontal" />                        // defaults: 44px mark
<Logo variant="primary" size={48} />                 // mark height in px
<Logo variant="icon" size={24} className="text-chrome" />
<Logo variant="stacked" title={null} />              // decorative, aria-hidden
```

`size` is always **the rendered height of the mark in px**, not the width of the
lockup — the mark is the module everything else is measured from. Overall width
follows from the variant:

| Variant | Default `size` | Rendered width | Rendered height |
|---------|---------------|----------------|-----------------|
| `primary` | 60 | `size × 5.287` | `size × 0.984` |
| `horizontal` | 44 | `size × 7.109` | `size × 0.995` |
| `stacked` | 72 | `size × 2.772` | `size × 1.842` |
| `icon` | 64 | `size` | `size` |
| `mono` | 46 | `size` | `size` |

Those multipliers hold at the default plate weight; below 30px the plate
thickens and the box grows by a fraction of a percent, so read the rendered
`width`/`height` off the element rather than assuming the ratio.

**Colour.** Every Chrome-valued part — the plate, the F, `FAHRENHEIT` — is
`currentColor`, so the logo takes the colour of whatever it sits in. The degree
mark and the F terminal are always Torch (`--color-torch`); `TIRE` in the primary
and stacked lockups is always Steel (`--color-steel`). Do not override them.

**Accessibility.** The component renders `role="img"` with a `<title>` and
`aria-label`. Pass `title={null}` when the logo sits directly beside the same
words in text, so a screen reader does not read the name twice.

## Clear space

Clear space on all sides equals the height of the F's stem — 48 of the mark's 96
units, so **half the mark's height**. Nothing else enters that band: no type, no
rule, no photograph edge, no button.

| Variant at default size | Clear space |
|-------------------------|-------------|
| `primary` (mark 60) | 30px |
| `horizontal` (mark 44) | 22px |
| `stacked` (mark 72) | 36px |
| `icon` (mark 64) | 32px |

In general: `clear space = size / 2`.

## Minimum sizes

- **Horizontal lockup: 120px wide** (`size={17}` → 121px). Below that the
  wordmark counters close up. Note that at this size the mark is in its heaviest
  band, so the F's terminal is already gone and the degree mark is carrying the
  Torch on its own — which is exactly what it is for.
- **Icon on screen: 24px.** `Logo.tsx` handles the small-size geometry from
  `size` alone. Plate weight bands: 4.5 (lockup mark ≥56px), 5 (mark standing
  alone ≥56px), 5.5 (≥44), 7 (≥30), 10 (<30). Below 30px the plate also pulls in
  a unit so the thicker stroke does not eat the chamfers, and **below 24px the F
  drops its orange terminal** — a 9-unit block under a pixel wide reads as dirt,
  not as an accent.
- **Icon in print: 12mm.**
- **Single colour stitched: 18mm wide.**

Two more limits follow from the mono `TIRE` line, which must not fall below 8px:

- Do not use the **primary** lockup below `size={40}` (≈212px wide) — use
  `horizontal` instead.
- Do not use the **stacked** lockup below `size={48}` (≈133px wide).

## Never

- Never on a photograph without a Void panel behind it.
- Never stretched — always scale proportionally.
- Never outlined, rotated, or given a shadow or a glow. There are no shadows and
  no glows anywhere in this system.
- Never drop the degree mark, and never render it in anything but Torch. It is
  part of the wordmark, not decoration.
- Never rebuild a lockup by setting the wordmark in live type beside the icon.
  The gap, the baselines, the tracking and the F→A kern are already baked into
  the geometry these files ship.
- Never add colours. Chrome, Torch and Steel are the only values in the mark.

## For print, sign and cut vendors

**The wordmark in every `.svg` is real outlined path geometry, not `<text>`.**
Archivo and JetBrains Mono are *not* required to open, place, RIP or cut these
files, and the lettering cannot reflow into a substitute face. The outlines were
taken from the shipped font binaries at the locked weights (Archivo 900,
JetBrains Mono 500) and verified pixel-for-pixel against live text rendering at
300px — including the one kern pair the font applies between `F` and `A`.

Two things a vendor still needs to know:

- In the four colour files the **plate is a stroked path** (`stroke-width` 4.5 to
  5.5 in the mark's 96-unit space), matching the board exactly. Expand or outline
  the stroke before sending it to a cutter.
- `logo-mono.svg` is already fully expanded: the plate is a filled `evenodd`
  outline and the F is filled bars. **This is the file for embroidery, vinyl and
  any single-colour reproduction.** It uses `currentColor`, so one file serves
  Chrome on Void, Void on Chrome and all-Torch — set the colour at placement.

Every file is self-contained: no external references, no embedded rasters, no
fonts, no filters.

## Regenerating

The outlines are static, checked-in geometry. If a lockup ever needs to change
(new tracking, a new size, a fourth variant), regenerate the paths from the font
binaries rather than editing path data by hand — nudging outlined lettering is
how a wordmark silently stops being Archivo.
