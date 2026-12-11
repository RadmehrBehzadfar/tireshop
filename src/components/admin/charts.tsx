import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { formatStoredCents } from "@/lib/admin/status";

/**
 * Charts, drawn by hand in SVG.
 *
 * No chart library is installed and none is going to be. These are deliberately
 * plain: a real axis with real tick values, every bar labelled, no gradient, no
 * shadow, no rounded cap. Torch marks one thing — the current period, or the
 * one series being argued about — and everything else is Steel and Chrome, so
 * the highlight still means something.
 *
 * Values are printed on the marks rather than hidden behind a hover, because
 * the page is read on a shop counter and half the time nobody is holding the
 * mouse.
 */

export type SeriesTone = "steel" | "chrome" | "torch" | "edge";

const FILL: Record<SeriesTone, string> = {
  steel: "fill-steel",
  chrome: "fill-chrome",
  torch: "fill-torch",
  edge: "fill-edge",
};

const STROKE: Record<SeriesTone, string> = {
  steel: "stroke-steel",
  chrome: "stroke-chrome",
  torch: "stroke-torch",
  edge: "stroke-edge",
};

export type ValueFormat = "money" | "count";

/** `$1.5k`, `$860`, `12`. Axis labels have to be short or they collide. */
function formatAxis(value: number, format: ValueFormat): string {
  if (format === "count") return String(Math.round(value));
  const dollars = value / 100;
  if (Math.abs(dollars) >= 10_000) return `$${Math.round(dollars / 1000)}k`;
  if (Math.abs(dollars) >= 1000) return `$${(dollars / 1000).toFixed(1)}k`;
  return `$${Math.round(dollars)}`;
}

function formatExact(value: number, format: ValueFormat): string {
  return format === "count" ? String(Math.round(value)) : formatStoredCents(Math.round(value));
}

/** Round an axis maximum up to something a human would have chosen. */
function niceMax(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalised = value / magnitude;
  const step = normalised <= 1 ? 1 : normalised <= 2 ? 2 : normalised <= 5 ? 5 : 10;
  return step * magnitude;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function ChartFrame({
  title,
  note,
  legend,
  children,
}: {
  title?: string;
  note?: ReactNode;
  legend?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="chamfer-14 border border-edge bg-panel p-s-4">
      {(title != null || legend != null) && (
        <div className="mb-s-3 flex flex-wrap items-center justify-between gap-s-3">
          {title != null && (
            <p className="font-mono text-mono-label uppercase text-steel">{title}</p>
          )}
          {legend}
        </div>
      )}
      {children}
      {note != null && <p className="mt-s-3 text-small text-steel">{note}</p>}
    </div>
  );
}

export function Legend({ items }: { items: { label: string; tone: SeriesTone }[] }) {
  return (
    <ul className="flex flex-wrap items-center gap-s-4">
      {items.map((item) => (
        <li key={item.label} className="flex items-center gap-s-2">
          <span
            aria-hidden="true"
            className={cn(
              "inline-block h-[8px] w-[16px]",
              item.tone === "torch"
                ? "bg-torch"
                : item.tone === "chrome"
                  ? "bg-chrome"
                  : item.tone === "steel"
                    ? "bg-steel"
                    : "bg-edge",
            )}
          />
          <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-steel">
            {item.label}
          </span>
        </li>
      ))}
    </ul>
  );
}

/* ────────────────────────────────────────────────────────────── columns ──*/

export type ColumnSeries = { name: string; tone: SeriesTone; values: number[] };

/**
 * Vertical bars over a labelled y axis. One or two series; two are drawn side
 * by side rather than stacked, because a stack hides the smaller of the pair.
 */
export function ColumnChart({
  labels,
  series,
  format,
  highlightIndex,
  height = 240,
  ariaLabel,
  showValues = true,
}: {
  labels: string[];
  series: ColumnSeries[];
  format: ValueFormat;
  /** Paints this column Torch. Use it for "now", not for "best". */
  highlightIndex?: number;
  height?: number;
  ariaLabel: string;
  showValues?: boolean;
}) {
  const width = 760;
  const padding = { top: 18, right: 12, bottom: 30, left: 58 };
  const plotWidth = width - padding.left - padding.right;
  const plotHeight = height - padding.top - padding.bottom;

  const rawMax = Math.max(0, ...series.flatMap((entry) => entry.values));
  const max = niceMax(rawMax);
  const ticks = [0, max / 4, max / 2, (max * 3) / 4, max];

  const slot = plotWidth / Math.max(labels.length, 1);
  const groupWidth = slot * 0.62;
  const barWidth = groupWidth / series.length;

  const yOf = (value: number) => padding.top + plotHeight - (value / max) * plotHeight;

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      className="h-auto w-full"
    >
      <title>{ariaLabel}</title>

      {ticks.map((tick) => (
        <g key={tick}>
          <line
            x1={padding.left}
            x2={width - padding.right}
            y1={yOf(tick)}
            y2={yOf(tick)}
            className="stroke-edge"
            strokeWidth={1}
          />
          <text
            x={padding.left - 8}
            y={yOf(tick) + 3}
            textAnchor="end"
            className="fill-steel font-mono"
            fontSize={10}
          >
            {formatAxis(tick, format)}
          </text>
        </g>
      ))}

      {labels.map((label, index) => {
        const groupLeft = padding.left + slot * index + (slot - groupWidth) / 2;
        const highlighted = highlightIndex === index;
        return (
          <g key={`${label}-${index}`}>
            {series.map((entry, seriesIndex) => {
              const value = entry.values[index] ?? 0;
              const top = yOf(value);
              const barHeight = Math.max(value > 0 ? 1 : 0, padding.top + plotHeight - top);
              const tone: SeriesTone =
                highlighted && seriesIndex === 0 ? "torch" : entry.tone;
              return (
                <rect
                  key={entry.name}
                  x={groupLeft + barWidth * seriesIndex}
                  y={top}
                  width={Math.max(barWidth - 1, 1)}
                  height={barHeight}
                  className={FILL[tone]}
                />
              );
            })}

            {showValues && series.length === 1 && (series[0].values[index] ?? 0) > 0 && (
              <text
                x={groupLeft + groupWidth / 2}
                y={yOf(series[0].values[index]) - 6}
                textAnchor="middle"
                className={highlighted ? "fill-torch font-mono" : "fill-chrome font-mono"}
                fontSize={9}
              >
                {formatAxis(series[0].values[index], format)}
              </text>
            )}

            <text
              x={padding.left + slot * index + slot / 2}
              y={height - 10}
              textAnchor="middle"
              className={highlighted ? "fill-chrome font-mono" : "fill-steel font-mono"}
              fontSize={10}
            >
              {truncate(label, 9)}
            </text>
          </g>
        );
      })}

      <line
        x1={padding.left}
        x2={width - padding.right}
        y1={padding.top + plotHeight}
        y2={padding.top + plotHeight}
        className="stroke-steel"
        strokeWidth={1}
      />
    </svg>
  );
}

/* ───────────────────────────────────────────────────────────────── rows ──*/

export type BarRow = {
  label: string;
  value: number;
  caption?: string;
  highlight?: boolean;
};

/** Horizontal bars, ranked. The format everything from top SKUs to discount cost wants. */
export function BarRows({
  rows,
  format,
  ariaLabel,
  labelWidth = 210,
  tone = "steel",
}: {
  rows: BarRow[];
  format: ValueFormat;
  ariaLabel: string;
  labelWidth?: number;
  tone?: SeriesTone;
}) {
  const width = 760;
  const rowHeight = 30;
  const barHeight = 12;
  const valueWidth = 96;
  const height = Math.max(rows.length * rowHeight + 8, 40);
  const plotLeft = labelWidth + 12;
  const plotWidth = width - plotLeft - valueWidth;
  const max = niceMax(Math.max(0, ...rows.map((row) => row.value)));

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMidYMid meet"
      className="h-auto w-full"
    >
      <title>{ariaLabel}</title>

      {rows.map((row, index) => {
        const y = index * rowHeight + 6;
        const barLength = max > 0 ? (row.value / max) * plotWidth : 0;
        return (
          <g key={`${row.label}-${index}`}>
            <text
              x={0}
              y={y + barHeight - 1}
              className="fill-chrome font-mono"
              fontSize={11}
            >
              {truncate(row.label, Math.floor(labelWidth / 6.4))}
            </text>
            {row.caption != null && (
              <text x={0} y={y + barHeight + 12} className="fill-steel font-mono" fontSize={9}>
                {truncate(row.caption, Math.floor(labelWidth / 5.4))}
              </text>
            )}
            <rect
              x={plotLeft}
              y={y}
              width={plotWidth}
              height={barHeight}
              className="fill-edge"
            />
            <rect
              x={plotLeft}
              y={y}
              width={Math.max(barLength, row.value > 0 ? 1 : 0)}
              height={barHeight}
              className={FILL[row.highlight ? "torch" : tone]}
            />
            <text
              x={width}
              y={y + barHeight - 1}
              textAnchor="end"
              className="fill-chrome font-mono"
              fontSize={11}
            >
              {formatExact(row.value, format)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

/* ─────────────────────────────────────────────────────────── sparkline ──*/

/** A 30-day trace. No axis: it is a shape, and the numbers are in the tiles above. */
export function Sparkline({
  values,
  ariaLabel,
  height = 64,
  tone = "steel",
}: {
  values: number[];
  ariaLabel: string;
  height?: number;
  tone?: SeriesTone;
}) {
  const width = 760;
  const max = niceMax(Math.max(0, ...values));
  const step = values.length > 1 ? width / (values.length - 1) : width;
  const yOf = (value: number) => height - 2 - (value / max) * (height - 8);

  const points = values.map((value, index) => `${index * step},${yOf(value)}`).join(" ");

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className="h-[64px] w-full"
    >
      <title>{ariaLabel}</title>
      <line
        x1={0}
        x2={width}
        y1={height - 2}
        y2={height - 2}
        className="stroke-edge"
        strokeWidth={1}
      />
      <polyline
        points={points}
        fill="none"
        className={STROKE[tone]}
        strokeWidth={1.5}
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/* ────────────────────────────────────────────────────────── split bar ──*/

/** A single 100% bar. Two or three parts, labelled underneath. */
export function SplitBar({
  parts,
  format,
  ariaLabel,
}: {
  parts: { label: string; value: number; tone: SeriesTone }[];
  format: ValueFormat;
  ariaLabel: string;
}) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  const width = 760;
  const height = 24;

  let cursor = 0;

  return (
    <div>
      <svg
        role="img"
        aria-label={ariaLabel}
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        className="h-[24px] w-full"
      >
        <title>{ariaLabel}</title>
        {total === 0 ? (
          <rect x={0} y={0} width={width} height={height} className="fill-edge" />
        ) : (
          parts.map((part) => {
            const partWidth = (part.value / total) * width;
            const x = cursor;
            cursor += partWidth;
            return (
              <rect
                key={part.label}
                x={x}
                y={0}
                width={Math.max(partWidth - 1, 0)}
                height={height}
                className={FILL[part.tone]}
              />
            );
          })
        )}
      </svg>
      <ul className="mt-s-3 flex flex-wrap gap-s-5">
        {parts.map((part) => (
          <li key={part.label} className="flex items-center gap-s-2">
            <span
              aria-hidden="true"
              className={cn(
                "inline-block h-[8px] w-[16px]",
                part.tone === "torch"
                  ? "bg-torch"
                  : part.tone === "chrome"
                    ? "bg-chrome"
                    : part.tone === "steel"
                      ? "bg-steel"
                      : "bg-edge",
              )}
            />
            <span className="font-mono text-[11px] text-chrome">
              {formatExact(part.value, format)}
            </span>
            <span className="font-mono text-[10px] uppercase tracking-[0.12em] text-steel">
              {part.label}
              {total > 0 ? ` · ${Math.round((part.value / total) * 100)}%` : ""}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
