import type { Metadata } from "next";

import { InteractiveLogo } from "@/components/brand/InteractiveLogo";
import { Logo, type LogoVariant } from "@/components/brand/Logo";
import { Container, PageHeader, SectionHeader } from "@/components/shop/PageHeader";
import { Panel, SpecBadge } from "@/components/ui";
import { MARK_WIDTH, MARK_HEIGHT, UNITS } from "@/lib/brand/mark.js";

export const metadata: Metadata = {
  title: "The mark",
  description:
    "The BandB logo: a B and the same B turned over, with the Torch diamond for the \"and\". Spin it, turn it over, download the files.",
};

const LOCKUPS: { variant: LogoVariant; name: string; use: string; size: number; files: string[] }[] = [
  {
    variant: "horizontal",
    name: "Horizontal",
    use: "The site header, email, receipts, storage tags.",
    size: 44,
    files: ["logo-horizontal.svg", "logo-horizontal-light.svg"],
  },
  {
    variant: "primary",
    name: "Primary",
    use: "Documents, the shop sign, the van.",
    size: 52,
    files: ["logo-primary.svg", "logo-primary-light.svg"],
  },
  {
    variant: "stacked",
    name: "Stacked",
    use: "Social posts, window vinyl, the back of a work shirt.",
    size: 64,
    files: ["logo-stacked.svg", "logo-stacked-light.svg"],
  },
  {
    variant: "icon",
    name: "Mark",
    use: "Where the name is already said: a stamp, a tag, a sidewall.",
    size: 64,
    files: ["logo-icon.svg", "logo-icon-light.svg", "logo-mono.svg"],
  },
  {
    variant: "tile",
    name: "Tile",
    use: "Favicon, app icon, social avatar.",
    size: 64,
    files: ["logo-tile.svg"],
  },
];

const COLOURS = [
  { name: "Chrome", hex: "#E8EDF2", role: "The letters, on dark.", swatch: "bg-chrome" },
  { name: "Torch", hex: "#FF5B04", role: "The diamond, and nothing else.", swatch: "bg-torch" },
  { name: "Steel", hex: "#8A99A8", role: "TIRE, under the wordmark.", swatch: "bg-steel" },
  { name: "Void", hex: "#0C0F12", role: "The ground, and the letters on light.", swatch: "bg-void" },
];

const EMBED = `<script type="module" src="/bandb/bandb-logo.js"></script>

<bandb-logo behavior="play" style="height:240px; color:#E8EDF2"></bandb-logo>`;

export default function BrandPage() {
  return (
    <>
      <Container>
        <PageHeader
          eyebrow="The mark"
          title="B, and B turned over."
          lede={
            <>
              The mark is a B and the same B seen from behind, facing each other across a slot.
              The Torch diamond between them is the &ldquo;and&rdquo;. Turn the pair half a
              revolution and each letter lands where the other was, so however you spin it, it
              comes back to the logo. Like a set of tires on a balancer, it is made to be handled.
            </>
          }
        />
      </Container>

      <Container className="py-s-7 lg:py-s-8">
        <Panel bordered chamfered className="grid place-items-center gap-s-6 overflow-hidden px-s-4 py-s-8 lg:py-s-9">
          <InteractiveLogo variant="mark" size={200} behavior="play" intro title="BandB" className="max-w-full" />
          <p className="text-center font-mono text-mono-label text-steel uppercase">
            Drag to spin <span aria-hidden="true">·</span> Tap to turn it over{" "}
            <span aria-hidden="true">·</span> Tap the diamond
          </p>
        </Panel>
        <p className="mt-s-3 font-mono text-[11px] tracking-[0.12em] text-steel uppercase">
          Keyboard: tab to it, then Enter, or the arrow keys.
        </p>
      </Container>

      <Container className="flex flex-col gap-s-8 pb-s-9">
        <section className="flex flex-col gap-s-6">
          <SectionHeader
            index="01"
            title="Lockups"
            description="Five arrangements, one geometry. The files are outlines, not type: they open, print and cut without the fonts."
          />
          <ul className="grid gap-s-4 md:grid-cols-2 xl:grid-cols-3">
            {LOCKUPS.map((l) => (
              <li key={l.variant}>
                <Panel bordered chamfered className="flex h-full flex-col gap-s-5 p-s-5">
                  <div className="grid min-h-[132px] place-items-center text-chrome">
                    <Logo variant={l.variant} size={l.size} title={null} />
                  </div>
                  <div className="mt-auto flex flex-col gap-s-2 border-t border-edge pt-s-4">
                    <h3 className="text-subhead text-chrome">{l.name}</h3>
                    <p className="text-small text-steel">{l.use}</p>
                    <ul className="mt-s-1 flex flex-wrap gap-x-s-4 gap-y-s-1">
                      {l.files.map((file) => (
                        <li key={file}>
                          <a
                            href={`/${file}`}
                            download
                            className="font-mono text-[12px] text-chrome underline decoration-edge underline-offset-4 hover:decoration-torch"
                          >
                            {file}
                          </a>
                        </li>
                      ))}
                    </ul>
                  </div>
                </Panel>
              </li>
            ))}
            <li>
              <div className="chamfer-14 flex h-full flex-col gap-s-5 bg-chrome p-s-5 text-void">
                <div className="grid min-h-[132px] place-items-center">
                  <Logo variant="primary" size={44} title={null} light />
                </div>
                <div className="mt-auto flex flex-col gap-s-2 border-t border-void/15 pt-s-4">
                  <h3 className="text-subhead">On a light ground</h3>
                  <p className="text-small">
                    Invoices, print and email only. The letters and TIRE go Void; the diamond stays Torch.
                  </p>
                </div>
              </div>
            </li>
          </ul>
        </section>

        <section className="flex flex-col gap-s-6">
          <SectionHeader
            index="02"
            title="Construction"
            description="Straight bars and 45° cuts, like a machined part. No curves. Every number below is in units of the mark's height."
          />
          <div className="grid gap-s-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:items-center">
            <Panel bordered chamfered className="grid place-items-center p-s-7 text-chrome">
              <Logo variant="icon" size={160} title={null} />
            </Panel>
            <ul className="grid grid-cols-2 gap-s-3 sm:grid-cols-3">
              <li><SpecBadge label="Height" value={`${MARK_HEIGHT} U`} /></li>
              <li><SpecBadge label="Width" value={`${MARK_WIDTH} U`} /></li>
              <li><SpecBadge label="Cut" value="45°" /></li>
              <li><SpecBadge label="Spine" value={`${UNITS.stem} U`} /></li>
              <li><SpecBadge label="Slot" value={`${UNITS.slot} U`} /></li>
              <li><SpecBadge label="Plate" value="16 U" /></li>
              <li className="col-span-2 sm:col-span-3">
                <p className="max-w-[64ch] text-small text-steel">
                  The waist sits two units above centre, so the top bowl is the smaller, as it is
                  in any well-drawn B. Where the two waist notches meet they open a square pocket;
                  the diamond sits in it with {UNITS.clearance} units clear of every cut. Plate is
                  the thickness the letters are machined to when the mark is handled in 3D.
                </p>
              </li>
            </ul>
          </div>
        </section>

        <section className="flex flex-col gap-s-6">
          <SectionHeader index="03" title="Colour" description="Four values, all from the shop's palette. Torch is the diamond and only the diamond." />
          <ul className="grid gap-s-4 sm:grid-cols-2 lg:grid-cols-4">
            {COLOURS.map((c) => (
              <li key={c.name}>
                <Panel bordered className="flex items-center gap-s-4 p-s-4">
                  <span aria-hidden="true" className={`chamfer-8 h-s-8 w-s-8 shrink-0 border border-edge ${c.swatch}`} />
                  <span className="flex flex-col gap-s-1">
                    <span className="text-subhead text-chrome">{c.name}</span>
                    <span className="font-mono text-mono-spec text-chrome">{c.hex}</span>
                    <span className="text-small text-steel">{c.role}</span>
                  </span>
                </Panel>
              </li>
            ))}
          </ul>
        </section>

        <section className="flex flex-col gap-s-6">
          <SectionHeader index="04" title="Room and size" />
          <ul className="grid gap-s-4 md:grid-cols-3">
            <li>
              <Panel bordered className="h-full p-s-5">
                <h3 className="text-subhead text-chrome">Clear space</h3>
                <p className="mt-s-2 text-small text-steel">
                  Half the mark&rsquo;s height on every side. Nothing enters it: no type, no rule, no photograph edge.
                </p>
              </Panel>
            </li>
            <li>
              <Panel bordered className="h-full p-s-5">
                <h3 className="text-subhead text-chrome">Smallest</h3>
                <p className="mt-s-2 text-small text-steel">
                  The mark at 16px on screen, 8mm in print. The horizontal lockup at 120px wide. The primary
                  and stacked lockups no smaller than 40px of mark, where TIRE reaches 8px.
                </p>
              </Panel>
            </li>
            <li>
              <Panel bordered className="h-full p-s-5">
                <h3 className="text-subhead text-chrome">Never</h3>
                <p className="mt-s-2 text-small text-steel">
                  Stretched, outlined, re-coloured, set in live type, or given a shadow or a glow. The
                  diamond is never dropped from a colour logo; in one colour it takes the ink.
                </p>
              </Panel>
            </li>
          </ul>
        </section>

        <section className="flex flex-col gap-s-6">
          <SectionHeader
            index="05"
            title="On another website"
            description="The spinning logo is one small script with no dependencies. Copy the brand-kit folder to the other site, then add two lines."
          />
          <Panel bordered chamfered className="overflow-x-auto p-s-5">
            <pre className="font-mono text-[13px] leading-[22px] text-chrome">
              <code>{EMBED}</code>
            </pre>
          </Panel>
          <p className="max-w-[64ch] text-small text-steel">
            The letters take the element&rsquo;s CSS colour. <code className="font-mono text-chrome">behavior=&quot;hover&quot;</code>{" "}
            gives the header treatment: one half turn when the pointer arrives. Without JavaScript, or with
            reduced motion asked for, it is the plain logo.
          </p>
        </section>
      </Container>
    </>
  );
}
