# BandB

Tire retail, installation and seasonal tire storage. Shop in Markham, serving the
Greater Toronto Area. Established 2007.

**Positioning line:** _Order online. We install. We store. We swap every season._

Three revenue lines, in brand priority order:

1. **Seasonal storage + changeover** — the recurring-revenue product. "You never carry a tire again."
2. **Installation** — mounting, balancing, done properly, usually under an hour.
3. **Tire sales** — online ordering with vehicle fitment search.

Brand personality: competent, direct, mechanical, honest. Proper trade
craftsmanship, not car-dealership polish. Never premium-luxury, never
cheap-and-cheerful, never upselling.

## Stack

Next.js 16 (App Router, Turbopack) · React 19 · TypeScript · Tailwind CSS v4 ·
`src/` layout · `@/*` → `./src/*` · three.js 0.184.0 (pinned to match the prototype).

Tailwind v4 is **CSS-first** — there is no `tailwind.config.js`. The theme lives
in `@theme` blocks in `src/app/globals.css`. Fonts are self-hosted at build time
via `next/font/google`; there is no runtime Google Fonts request.

## The design system is locked

`designPrototype/README.md` is the approved spec and the source of truth. Every
hex, size, tracking and clip-path in it is final and already in production.
**Do not substitute, round, or improve them.**

Tokens are defined once, in `src/app/globals.css`. Use the utilities; never
hardcode a hex or a pixel value that a token already covers, and never add a new
colour, font size or spacing step without the client approving it first.

| Token | Hex | Use |
|---|---|---|
| `void` | `#0C0F12` | Primary background. Every layout starts here. |
| `panel` | `#14181D` | Raised surfaces: cards, price blocks, nav, fields |
| `panel-2` | `#1B2027` | Table stripes, inset wells, hovered rows |
| `edge` | `#2A323B` | 1px borders and dividers. Also the disabled fill. |
| `torch` | `#FF5B04` | **Signature.** CTAs, active states, the mark. |
| `torch-dark` | `#D94A00` | Hover / pressed only. Never a resting fill. |
| `steel` | `#8A99A8` | Secondary text, labels, captions |
| `chrome` | `#E8EDF2` | Primary text on dark |
| `confirm` | `#4ADE80` | In-stock / booked / paid. Success only. |

Type: `font-display` (Archivo) · `font-body` (Barlow) · `font-mono` (JetBrains Mono).
Scale: `text-display-xl`, `text-display-l`, `text-heading`, `text-subhead`,
`text-body`, `text-small`, `text-mono-spec`, `text-mono-label` — each already
carries its locked line-height, tracking and weight.

Spacing: 4px base, `s-1`…`s-10` (4 8 12 16 24 32 48 64 96 128). Nothing sits on a
half step.

### Non-negotiable rules

- **Chamfers, never `border-radius`.** The corner treatment is a clipped corner,
  like a machined part, cut on the **top-right and bottom-left only**. Use
  `chamfer-8` (chips, inputs, badges), `chamfer-9`/`chamfer-10` (buttons and their
  border wrapper), `chamfer-14` (cards, panels, modals).
- **No shadows and no glows. Anywhere.** Depth comes from the hairline border and
  the Void → Panel → Panel 2 value step. This includes focus states.
- **Monospace is a motif, not a fallback.** Every tire size, load/speed index,
  part number, price, order reference and storage bay number renders in JetBrains
  Mono. `225/65R17 102H` is never set in Barlow.
- **Torch Orange caps at ~5% of any layout.** It should never feel decorative.
- **One primary button per view.** Non-negotiable.
- Focus is a 2px Torch ring at 2px offset.
- Dark-first. Light layouts are the exception, used only where the medium demands
  it: invoices, print documents, email.

## The tire

`src/lib/tire/tire-model.js` is procedural three.js geometry — a real 225/65R17
with individually modelled tread blocks, cut sipes, moulded sidewall relief and a
machined aluminium wheel. **Reuse it; do not reimplement the geometry.**

Every tire in every asset is this object, on this rig, at this angle, so the whole
kit reads as shot on one set. The locked values live in `src/lib/tire/camera.ts`
— import them, never retype them:

- Camera: azimuth −45°, elevation 12° down, distance 1.30, fov 34, target = the
  tire's geometric centre.
- Lighting: hemisphere `0x30404e`/`0x0c0f12` @ 0.30 · warm key `0xfff1e0` @ 2.7 at
  (−4.2, 9.2, 3.2) · cool rim `0xa9d4ff` @ 4.4 at (6.0, 1.5, −5.2) · under-fill
  `0x1d2630` @ 0.6 at (1, −4, 2). ACES Filmic, exposure 1.15, PCF soft shadows.

No real manufacturer names or logos, ever. `BANDB` and the `TORCH`
programme codes are the only marks that appear on a tire.

Adding a tread programme is one entry in the `PATTERNS` object in
`tire-model.js`. No other change.

See `docs/PHOTO-TO-TIRE.md` for turning photos of a real tire into a `.glb` plus
baked stills.

## The logo

The mark is a B and the same B turned over, with the Torch diamond between them
for the "and". `src/lib/brand/mark.js` is its only geometry: the React `<Logo>`,
the interactive `<bandb-logo>` (`src/lib/brand/bandb-logo.js`), the files in
`public/`, the favicon and the portable `brand-kit/` are all drawn from it. Change
it there, then `npm run brand`; a test fails while any written file is stale.
Rules and sizes: `src/components/brand/README.md`. "Fahrenheit" was a working
name and is retired; two key-derivation labels in `src/lib/auth/throttle.ts` and
`src/lib/compliance/app-key.ts` still contain it on purpose — changing them would
invalidate data already encrypted.

## Kaissa, the shop's POS

Connecting this site to the shop's Kaissa system is specified in `docs/KAISSA_STOREFRONT_INTEGRATION.md` — read it in full before touching catalogue, stock, cart, checkout or order code, and where it disagrees with Kaissa's own API doc, it is right.

## Commands

```bash
npm run dev    # app on :3000
npm run build
npm run lint
npm run brand  # rewrite the logo files from src/lib/brand/mark.js
```

The original design references are in `designPrototype/`. They are reference
only — read them for exact values and copy, don't port the `.dc.html` wrapper.
To view them: `python -m http.server 8000` from the repo root, then open
`http://localhost:8000/designPrototype/hero-tire.html`.
