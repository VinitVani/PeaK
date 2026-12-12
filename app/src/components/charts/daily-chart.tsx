"use client";

import { useEffect, useRef, useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useSetScrub, type Scrub } from "@/components/scrub";
import type { DailyPoint } from "@/lib/daily";
import { addDaysIso, dateShort, inr, inrDelta, pctDelta } from "@/lib/format";
import { AXIS_TICK, ChartShell, Legend, TooltipBox } from "./chart-shell";

type Range = "1W" | "1M" | "3M";
const RANGE_DAYS: Record<Range, number> = { "1W": 7, "1M": 30, "3M": 90 };

type Row = { date: string; portfolio: number; bench: number | null; total: number; flow: number };

/**
 * Daily performance vs. Nifty 50, both rebased to 100 at the start of the range. The
 * portfolio line is a performance index (DAILY-02 / CALC-02): SIPs, monthly updates and
 * added holdings don't show up as jumps.
 */
export function DailyChart({ series, bench, benchLabel = "Nifty 50" }: { series: DailyPoint[]; bench: Record<string, number>; benchLabel?: string }) {
  const [range, setRange] = useState<Range>("1M");
  // Lines draw in once on first mount; switching ranges swaps data without a redraw.
  const [animate, setAnimate] = useState(true);

  // Time scrub: publish the hovered point so the hero can travel to it. rAF-coalesced —
  // one state update per frame at most — and cleared on leave, range change and unmount.
  const setScrub = useSetScrub();
  const scrubRaf = useRef(0);
  const scrubPending = useRef<Scrub | null>(null);
  const publishScrub = (s: Scrub | null) => {
    scrubPending.current = s;
    if (scrubRaf.current) return;
    scrubRaf.current = requestAnimationFrame(() => {
      scrubRaf.current = 0;
      setScrub(scrubPending.current);
    });
  };
  const clearScrub = () => {
    scrubPending.current = null;
    if (scrubRaf.current) {
      cancelAnimationFrame(scrubRaf.current);
      scrubRaf.current = 0;
    }
    setScrub(null);
  };
  useEffect(
    () => () => {
      if (scrubRaf.current) cancelAnimationFrame(scrubRaf.current);
      setScrub(null);
    },
    [setScrub],
  );

  const pickRange = (r: Range) => {
    setAnimate(false);
    setRange(r);
    clearScrub();
  };
  const last = series.at(-1);
  const cutoff = last ? addDaysIso(last.date, -RANGE_DAYS[range]) : "";
  // Start at the nearest point on or before the cutoff so the window is complete.
  let startIdx = 0;
  for (let i = 0; i < series.length; i++) {
    if (series[i].date <= cutoff) startIdx = i;
    else break;
  }
  const slice = series.slice(startIdx);
  const base = slice[0];
  // DAILY-07: index history can start later than the ledger. Rebase on the first day it
  // actually covers, so the line starts where real data starts rather than implying the
  // index sat flat through months it knows nothing about.
  const benchStart = slice.find((p) => bench[p.date] !== undefined);
  const baseBench = benchStart ? bench[benchStart.date] : undefined;
  const rows: Row[] = slice.map((p, i) => ({
    date: p.date,
    total: p.total,
    flow: i === 0 ? 0 : p.flow,
    portfolio: base && base.index > 0 ? (p.index / base.index) * 100 : 100,
    bench: baseBench !== undefined && bench[p.date] !== undefined ? (bench[p.date] / baseBench) * 100 : null,
  }));
  const lastRow = rows.at(-1);
  const pf = lastRow ? lastRow.portfolio - 100 : 0;
  const bm = lastRow?.bench != null ? lastRow.bench - 100 : null;
  const tone = (v: number) => (/[1-9]/.test(pctDelta(v)) ? (v > 0 ? "text-good" : "text-bad") : "");

  const ranges = (
    <div className="flex rounded-lg bg-surface-3 p-0.5 text-[12px] font-medium" role="tablist" aria-label="Range">
      {(Object.keys(RANGE_DAYS) as Range[]).map((r) => (
        <button key={r} type="button" role="tab" aria-selected={range === r} onClick={() => pickRange(r)} className={`px-2.5 py-1 rounded-md transition-colors ${range === r ? "bg-surface text-ink shadow-sm" : "text-ink-2 hover:text-ink"}`}>
          {r}
        </button>
      ))}
    </div>
  );

  const chart = (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="flex items-center gap-4 text-[13px] tnum">
          <span>
            <span className="text-ink-2">You </span>
            <span className={`font-semibold ${tone(pf)}`}>{rows.length >= 2 ? pctDelta(pf) : "—"}</span>
          </span>
          {bm !== null && rows.length >= 2 && (
            <span>
              <span className="text-ink-2">{benchLabel} </span>
              <span className={`font-semibold ${tone(bm)}`}>{pctDelta(bm)}</span>
              {/* DAILY-07: say so when the index covers a shorter window than your own line. */}
              {benchStart && base && benchStart.date !== base.date && <span className="text-muted"> since {dateShort(benchStart.date)}</span>}
            </span>
          )}
        </div>
        {ranges}
      </div>
      {rows.length < 2 ? (
        // UI-06: a single point draws nothing — say so instead of showing a blank chart.
        <div className="h-64 w-full flex items-center justify-center text-[13px] text-muted text-center px-6">Not enough daily values in this range yet. Pick a longer range, or check back after the next capture.</div>
      ) : (
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart
              data={rows}
              margin={{ top: 8, right: 8, left: 0, bottom: 0 }}
              onMouseMove={(st) => {
                const i = typeof st.activeTooltipIndex === "number" ? st.activeTooltipIndex : st.activeTooltipIndex != null ? Number(st.activeTooltipIndex) : NaN;
                const r = st.isTooltipActive && Number.isInteger(i) ? rows[i] : undefined;
                publishScrub(r ? { date: r.date, total: r.total, index: i } : null);
              }}
              onMouseLeave={clearScrub}
            >
              <CartesianGrid vertical={false} stroke="var(--grid)" />
              <XAxis dataKey="date" tickFormatter={(d: string) => dateShort(d)} tick={AXIS_TICK} axisLine={{ stroke: "var(--axis)" }} tickLine={false} minTickGap={32} />
              <YAxis domain={["auto", "auto"]} tickFormatter={(v: number) => v.toFixed(0)} tick={AXIS_TICK} axisLine={false} tickLine={false} width={40} />
              <ReferenceLine y={100} stroke="var(--axis)" />
              <Tooltip
                cursor={{ stroke: "var(--axis)" }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const r = payload[0].payload as Row;
                  return (
                    <TooltipBox
                      title={dateShort(r.date)}
                      rows={[
                        { color: "var(--c-pos)", label: "Net worth", value: inr(r.total) },
                        { label: "Performance vs start", value: pctDelta(r.portfolio - 100) },
                        ...(Math.abs(r.flow) >= 1 ? [{ label: "New money that day", value: inrDelta(r.flow) }] : []),
                        ...(r.bench !== null ? [{ color: "var(--c-neutral)", label: benchLabel, value: pctDelta(r.bench - 100) }] : []),
                      ]}
                    />
                  );
                }}
              />
              <Line type="monotone" dataKey="bench" stroke="var(--c-neutral)" strokeWidth={1.75} dot={false} isAnimationActive={animate} animationDuration={900} connectNulls />
              <Line type="monotone" dataKey="portfolio" stroke="var(--c-pos)" strokeWidth={2.25} dot={false} isAnimationActive={animate} animationDuration={900} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );

  const table = (
    <table className="w-full text-[13px] tnum">
      <thead>
        <tr className="border-b border-line">
          <th className="label text-left py-2 px-2">Date</th>
          <th className="label text-right py-2 px-2">Net worth</th>
          <th className="label text-right py-2 px-2">New money</th>
          <th className="label text-right py-2 px-2">You (indexed)</th>
          <th className="label text-right py-2 px-2">{benchLabel}</th>
        </tr>
      </thead>
      <tbody>
        {[...rows].reverse().map((r) => (
          <tr key={r.date} className="border-b border-line last:border-0">
            <td className="py-2 px-2">{dateShort(r.date)}</td>
            <td className="text-right py-2 px-2 font-medium">{inr(r.total)}</td>
            <td className="text-right py-2 px-2 text-ink-2">{Math.abs(r.flow) >= 1 ? inrDelta(r.flow) : "—"}</td>
            <td className="text-right py-2 px-2">{r.portfolio.toFixed(2)}</td>
            <td className="text-right py-2 px-2">{r.bench === null ? "—" : r.bench.toFixed(2)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartShell
      title="Your portfolio vs. the market"
      subtitle="Daily performance (new money excluded) and Nifty 50, both rebased to 100 at the start of the range."
      chart={chart}
      table={table}
      legend={
        <Legend
          items={[
            { color: "var(--c-pos)", label: "Your performance", line: true },
            { color: "var(--c-neutral)", label: benchLabel, line: true },
          ]}
        />
      }
    />
  );
}
