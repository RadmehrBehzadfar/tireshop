# Motion

"Machine shop kinetics." The tokens in `src/app/globals.css` say what things look
like at rest, and they are locked. This says how things get there. Every animation
ends on those exact values, and nothing here adds a colour, type size or spacing
step. No animation library: CSS, the browser's own APIs and the three.js stage the
project already had.

All the CSS is in `src/app/motion.css`, with the rules at the top of the file.

## Reach for these first

| Component | What it does | Use it on |
|---|---|---|
| `<Kinetic mode="lines">` | Each line pressed up out of a mask on Archivo's width axis | Display headlines |
| `<Kinetic mode="words">` | Each word rises out of its own mask | Headings |
| `<Kinetic mode="chars">` | A mono readout prints character by character | Eyebrows, bay codes, references |
| `<Odometer value="$89.95">` | Digits roll to their value on mechanical wheels | A number that is the point of the view. Not table rows |
| `<ScrubText>` | Words light up as the reader scrolls down to them | One statement per page, at most |
| `<Ticker>` | A band of display type that runs with the scroll | Sparingly |
| `<TireViewer>` | Rolls in along the ground, turns with the scroll | Every tire |

`PageHeader`, `SectionHeader`, `Button`, `Rule` and `Field` already animate, so a new
page built from them is done. A plain `h1` to `h3` gets the wipe on its own.

## You get these for free

- **Arrive on scroll.** `MotionRoot` hides what is still below the fold and releases
  each block as it comes into view. Nothing opts in. To opt a section out, put
  `data-rv-off` on it. To treat something that is not a block as one, add
  `data-rv-block`.
- **Page transitions.** Each route group has a `template.tsx`. The old page lifts away
  through a view transition, and the new one arrives through `.page-rise`.
- **Link feedback.** A 64px Torch segment runs along the top edge until a navigation lands.

## Rules that are easy to break

- **Keyframes name only their `from`** wherever they can, so an element finishes on its
  own computed values. Use `backwards` rather than `both`, so nothing keeps a transform
  afterwards: a leftover transform on an ancestor breaks `sticky` and `fixed` underneath.
- **The tire only turns on its axle** (`src/lib/tire/roll.ts`). The camera and lights are
  locked, so never move or orbit the camera to animate. The rest pose is exactly what
  `buildTire()` returned.
- **The logo does not animate.** The brand rules forbid stretching or rotating it.
- **The admin gets none of the scroll reveals.** It is a tool people use all day. Buttons
  and colour transitions still apply there.
- **Content must stay visible by default.** No element may start hidden in the server's
  HTML. If JavaScript fails, or the visitor asks for reduced motion, the page is simply
  the page. `motion.css` ends with the switches that guarantee it. Test any new effect
  with `prefers-reduced-motion: reduce` and with JavaScript off.

## The home page

`TireJourney` owns one WebGL stage in a fixed box. `data-tire-slot="hero"`, `"bay"` and
`"rack"` in the page only mark where the tire should stand. Its position is a pure
function of the scroll position, so scrolling back up plays the story in reverse.
`ChangeoverScene` is a plain readable list until `TireJourney` sets `data-live` on it.

Without WebGL, on two-core devices or with reduced motion, it falls back to one ordinary
viewer in the hero, and the section stays a list.
