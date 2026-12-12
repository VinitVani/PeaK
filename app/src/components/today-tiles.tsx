"use client";

import { useState, type ComponentProps, type ReactNode } from "react";
import { CountUp } from "@/components/motion";
import { useScrub, useScrubEnabled } from "@/components/scrub";
import { Badge, Delta, DeltaChip, FigureRow, Sparkline } from "@/components/ui";
import { dateShort, inr, inrCompact, inrDelta } from "@/lib/format";
import { MoveBreakdown, type Breakdown } from "./charts/move-breakdown";

export type PeriodFigure = {
  key: string;
  label: string;
  /** Serif figure text — "—" when the window has no history yet. */
  value: string;
  /** The number behind `value` — rendered as a counting-up numeral when present. */
  raw?: { value: number; format: NonNullable<ComponentProps<typeof CountUp>["format"]> };
  /** DeltaChip next to the context line; omitted when the window is unavailable. */
  chip?: { value: number; text: string };
  /** Quiet context line under the number. */
  context: ReactNode;
};

/**
 * The Briefing's hero: net worth set large as a statement figure, then the period
 * figures as an interactive strip. Each figure is a button — clicking opens "who
 * contributed how much" for that number underneath; clicking again closes it.
 */
export function TodayHero({
  netWorth,
  figures,
  breakdowns,
  art,
}: {
  netWorth: { total: number; exact: string; live: boolean; spark?: number[] };
  figures: PeriodFigure[];
  breakdowns: Record<string, Breakdown | undefined>;
  /** The Peak Terrain (or other hero art) — takes the sparkline's place when present. */
  art?: ReactNode;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const b = open ? breakdowns[open] : undefined;
  const toggle = (key: string) => setOpen((cur) => (cur === key ? null : key));
  const heroSelected = open === "networth";
  // Time scrub (hover on the daily chart): the hero travels to the hovered date.
  // Both hooks are safe without a provider — pages without the chart are unaffected.
  const scrub = useScrub();
  const scrubEnabled = useScrubEnabled();
  const sinceThen = scrub ? netWorth.total - scrub.total : 0;

  return (
    <div className="mb-12 min-w-0">
      <div className="flex flex-wrap items-end gap-x-12 gap-y-8">
        {/* Net worth — the page's one hero figure; still a button for "gain by holding". */}
        <button
        type="button"
        disabled={!breakdowns.networth}
        aria-expanded={heroSelected}
        aria-controls="tile-breakdown"
        onClick={() => toggle("networth")}
        className={`max-w-full min-w-0 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-4 focus-visible:ring-offset-page ${
          breakdowns.networth ? "cursor-pointer" : "cursor-default"
        }`}
      >
        <span className="flex items-center gap-2.5">
          <span className={`label transition-colors ${heroSelected ? "text-accent" : ""}`}>Net worth</span>
          {scrub ? <Badge>{dateShort(scrub.date)}</Badge> : netWorth.live ? <Badge tone="good">Live</Badge> : null}
        </span>
        <span className="mt-3.5 block min-w-0">
          <span
            className={`block w-fit border-b-2 pb-1 font-display num-display text-[44px] font-semibold leading-none tracking-[-0.015em] transition-colors sm:text-[54px] ${
              heroSelected ? "border-b-accent" : "border-b-transparent"
            }`}
          >
            {/* CountUp stays mounted (hidden) during a scrub so leaving it never replays the count. */}
            <span className={scrub ? "hidden" : undefined}>
              <CountUp value={netWorth.total} format="inrCompact" duration={1300} />
            </span>
            {scrub && <span className="tabular-nums">{inrCompact(scrub.total)}</span>}
          </span>
          <span className="mt-2.5 block font-mono text-[11px] text-muted tnum">
            {scrub ? `${inr(scrub.total)} on ${dateShort(scrub.date)}` : netWorth.exact}
          </span>
          {/* Reserved whenever a scrub is possible, so entering/leaving never shifts layout. */}
          {scrubEnabled && (
            <span className="mt-1 block font-mono text-[11px] tnum transition-opacity duration-150">
              {scrub ? (
                <>
                  <Delta value={sinceThen} text={inrDelta(sinceThen)} /> <span className="text-muted">since then</span>
                </>
              ) : (
                <span aria-hidden>{" "}</span>
              )}
            </span>
          )}
          {!art && netWorth.spark && netWorth.spark.length >= 2 && (
            <span className="mt-4 block w-[240px] max-w-full" aria-hidden>
              <Sparkline values={netWorth.spark} id="spark-networth" height={44} />
            </span>
          )}
        </span>
        </button>

        {/* The range: portfolio-as-mountains, filling the hero's horizon. */}
        {art && <div className="min-w-0 flex-1 basis-[360px] max-w-[600px] lg:ml-auto">{art}</div>}
      </div>

      {/* Period figures — figure-shaped buttons in a hairline-divided row. */}
      {/* Historical-window numbers don't follow the scrub — dim them while it's active. */}
      <FigureRow className={`mt-9 transition-opacity duration-150 ${scrub ? "opacity-50" : ""}`}>
        {figures.map((f) => {
          const available = !!breakdowns[f.key];
          const selected = open === f.key;
          return (
            <button
              key={f.key}
              type="button"
              disabled={!available}
              aria-expanded={selected}
              aria-controls="tile-breakdown"
              onClick={() => toggle(f.key)}
              className={`min-w-0 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-4 focus-visible:ring-offset-page ${
                available ? "cursor-pointer hover-lift" : "cursor-default"
              }`}
            >
              <span className={`label transition-colors ${selected ? "text-accent" : ""}`}>{f.label}</span>
              <span
                className={`mt-2.5 block w-fit border-b-2 pb-0.5 font-display num-display text-[23px] font-semibold leading-none tracking-[-0.01em] transition-colors sm:text-[25px] ${
                  selected ? "border-b-accent" : "border-b-transparent"
                }`}
              >
                {f.raw ? <CountUp value={f.raw.value} format={f.raw.format} /> : f.value}
              </span>
              <span className="mt-2 flex max-w-[320px] flex-wrap items-center gap-2 text-[12.5px] leading-snug">
                {f.chip && <DeltaChip value={f.chip.value} text={f.chip.text} />}
                <span className="min-w-0 text-muted">{f.context}</span>
              </span>
            </button>
          );
        })}
      </FigureRow>

      {b ? (
        <div id="tile-breakdown" className="mt-8 min-w-0 border-t border-line pt-6">
          <MoveBreakdown key={b.key} b={b} />
        </div>
      ) : (
        <p className="mt-5 text-[12px] text-muted">Select a figure to see what each holding contributed.</p>
      )}
    </div>
  );
}
