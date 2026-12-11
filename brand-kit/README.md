# BandB logo — portable kit

Everything needed to put the BandB logo, including the one you can spin, on any
website. No framework, no build step, no dependencies.

```
bandb-logo.js   the <bandb-logo> element
mark.js         the logo's geometry (bandb-logo.js imports it; keep them together)
svg/            the static logo files
index.html      a demo page: open it through any web server
preview.jpg     a still of the logo at rest, leaning, mid-spin, and the lockups
```

`bandb-logo.js`, `mark.js`, `index.html` and `svg/` are written by
`npm run brand` in the shop's repository. Edit `src/lib/brand/` there, not
these copies.

## Use it

1. Copy the folder to the site, e.g. as `/bandb/`.
2. Load the script once, anywhere on the page:

   ```html
   <script type="module" src="/bandb/bandb-logo.js"></script>
   ```

3. Place the logo:

   ```html
   <bandb-logo behavior="play" style="height:240px; color:#E8EDF2"></bandb-logo>
   ```

Browsers will not run a module script from a page opened straight off the disk
(`file://`). Serve the folder: any static host, or locally
`python -m http.server` in the folder and open `http://localhost:8000`.

## Attributes

| Attribute | Values | |
|---|---|---|
| `variant` | `mark` (default), `horizontal`, `primary`, `stacked` | The lockup. Only the mark turns; the wordmark stays put. |
| `behavior` | `play` (default), `hover`, `none` | `play`: drag, flick, tap, keyboard. `hover`: one half turn when the pointer arrives, for a logo inside a link. `none`: static. |
| `intro` | present or absent | One half turn when it first scrolls into view. |
| `label` | text | Accessible name. Default `BandB`. |

**Size** it with CSS `height` (or `width`) on the element. With neither, it is
96px tall.

**Colour:** the letters take the element's CSS `color`. The diamond is
`--bandb-torch` if set, otherwise `#FF5B04`. Dark or light letters are detected
and shaded to suit.

## Methods

```js
const logo = document.querySelector("bandb-logo");
logo.swap(1);    // one half turn; -1 for the other way
logo.spin(2.5);  // throw it, in turns per second; it coasts and lands on the logo
logo.reset();    // square it up
```

## Behaviour you can rely on

- It always comes to rest showing the logo. The two letters are exact mirror
  images, so every half turn gives the same picture.
- Nothing runs while it is still: no timers, no animation frames.
- With `prefers-reduced-motion: reduce`, or without JavaScript, it is the plain
  SVG logo. To keep the logo visible before the script loads, put the SVG from
  `svg/` inside the element; it will use it.
- Keyboard (`play`): Tab to it, then Enter or Space to turn it over, the arrow
  keys to choose the direction, Escape to square it up.
- On a touch screen a sideways drag spins it and a vertical one still scrolls
  the page.
