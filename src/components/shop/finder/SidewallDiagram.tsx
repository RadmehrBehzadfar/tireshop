import { cn } from "@/lib/cn";

/**
 * Where the size is on a tire, drawn rather than photographed: a tire seen
 * from the side with the lettering picked out on the sidewall, then that line
 * enlarged and each number bracketed. The sentences under it carry the actual
 * information, so the drawing is a picture for sighted people and a one-line
 * description for everybody else.
 *
 * Every group in the enlarged line is its own <text>, placed by hand, so the
 * brackets line up whatever monospace face the browser ends up using.
 */

const MARKS = [
  {
    mark: "1",
    code: "225",
    x: 177,
    from: 159,
    to: 195,
    sentence: "is the width of the tire, in millimetres.",
  },
  {
    mark: "2",
    code: "65",
    x: 221.1,
    from: 209,
    to: 233,
    sentence: "is the height of the sidewall, as a percentage of that width.",
  },
  {
    mark: "3",
    code: "R17",
    x: 258.6,
    from: 240,
    to: 277,
    sentence: "means radial construction, made to fit a 17-inch wheel.",
  },
  {
    mark: "4",
    code: "102H",
    x: 316.7,
    from: 292,
    to: 341,
    sentence: "is the load index and speed rating — match or beat both, never go lower.",
  },
] as const;

/* Five lug holes on a 20-unit circle, precomputed so server and client print
   identical attribute strings. */
const LUGS = [
  [66, 44],
  [85.02, 57.82],
  [77.76, 80.18],
  [54.24, 80.18],
  [46.98, 57.82],
] as const;

export function SidewallDiagram({
  arcId,
  className,
}: {
  /** Unique id for the curved text path. Two diagrams on a page need two ids. */
  arcId: string;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col gap-s-4 border border-edge bg-void p-s-4", className)}>
      <p className="max-w-[60ch] text-small text-steel">
        Look on the side of the tire, between the tread and the wheel. The size is moulded into the
        rubber. It is also printed on the sticker inside the driver&apos;s door frame.
      </p>

      <svg
        viewBox="0 0 360 128"
        role="img"
        aria-label="A tire seen from the side. The size, 225/65R17 102H, is moulded into the sidewall between the tread and the wheel, shown enlarged with each part numbered."
        className="h-auto w-full max-w-md"
      >
        <defs>
          <path id={arcId} d="M 23 64 A 43 43 0 0 1 109 64" />
        </defs>

        {/* The tire: carcass, tread band, wheel, hub, lugs. */}
        <circle cx="66" cy="64" r="58" className="fill-panel-2 stroke-edge" strokeWidth="1" />
        <circle cx="66" cy="64" r="55" fill="none" className="stroke-edge" strokeWidth="5" />
        <circle cx="66" cy="64" r="33" className="fill-edge" />
        <circle cx="66" cy="64" r="10" className="fill-panel-2" />
        {LUGS.map(([cx, cy]) => (
          <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="2.5" className="fill-void" />
        ))}

        {/* The lettering on the sidewall, and the band that picks it out. The
            lettering is decorative — as small as it is on a real tire — so it
            is hidden; the enlarged line and the sentences below carry it. */}
        <text aria-hidden="true" className="fill-steel font-mono" fontSize="7">
          <textPath href={`#${arcId}`} startOffset="50%" textAnchor="middle">
            225/65R17 102H
          </textPath>
        </text>
        <path
          d="M 29.9 27.9 A 51 51 0 0 1 102.1 27.9 L 94.3 35.7 A 40 40 0 0 0 37.7 35.7 Z"
          fill="none"
          className="stroke-chrome"
          strokeWidth="1.2"
        />
        <path
          d="M 102.1 27.9 L 150 34 M 94.3 35.7 L 150 84"
          fill="none"
          className="stroke-steel"
          strokeWidth="1"
          strokeDasharray="3 3"
        />

        {/* The same line, enlarged. */}
        <rect x="150" y="34" width="200" height="50" className="fill-panel-2 stroke-edge" strokeWidth="1" />
        {MARKS.map((mark) => (
          <text
            key={mark.code}
            x={mark.x}
            y="67"
            textAnchor="middle"
            fontSize="21"
            fontWeight="500"
            className="fill-chrome font-mono"
          >
            {mark.code}
          </text>
        ))}
        <text x="202.2" y="67" textAnchor="middle" fontSize="21" className="fill-steel font-mono">
          /
        </text>

        {MARKS.map((mark) => (
          <path
            key={`bracket-${mark.mark}`}
            d={`M ${mark.from} 92 V 98 H ${mark.to} V 92`}
            fill="none"
            className="stroke-steel"
            strokeWidth="1"
          />
        ))}
        {/* The numbers that tie each bracket to its sentence. 16 units keeps
            them at 11px or more on a 360px phone, where the drawing shrinks. */}
        {MARKS.map((mark) => (
          <text
            key={`mark-${mark.mark}`}
            x={mark.x}
            y="116"
            textAnchor="middle"
            fontSize="16"
            className="fill-steel font-mono"
          >
            {mark.mark}
          </text>
        ))}
      </svg>

      {/* list-style is reset, which makes Safari drop list semantics without the role. */}
      <ol role="list" className="grid gap-s-3 @xl:grid-cols-2">
        {MARKS.map((mark) => (
          <li key={mark.mark} className="flex items-start gap-s-3">
            <span
              aria-hidden="true"
              className="flex size-s-5 shrink-0 items-center justify-center border border-edge font-mono text-mono-label text-steel"
            >
              {mark.mark}
            </span>
            <p className="text-small text-steel">
              <span className="font-mono text-chrome">{mark.code}</span> {mark.sentence}
            </p>
          </li>
        ))}
      </ol>
    </div>
  );
}
