"use client";

import { Area, CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { inr, inrCompact, monthLabel, monthShort } from "@/lib/format";
import type { GoalFanPoint, GoalProjection } from "@/lib/plan";
import { AXIS_TICK, ChartShell, TooltipBox, tableCls } from "./chart-shell";

/**
 * The goal fan: 10th–90th percentile band from the Monte-Carlo projection with the
 * median path drawn through it. Band and median share one hue on purpose — they are
 * one concept (the projection); the target line is told apart by dash + label, and
 * the printed summary carries every number, so color is never the only cue.
 */

/** startMonth "YYYY-MM" + n months → "YYYY-MM" (calendar arithmetic, zone-free). */
function monthAt(startMonth: string, idx: number): string {
  const [y, m] = startMonth.split("-").map(Number);
  const t = m - 1 + idx;
  return `${y + Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
}

/** 30 → "~2.5 years", 8 → "8 months". */
function approxYears(m: number): string {
  if (m < 12) return `${m} month${m === 1 ? "" : "s"}`;
  const y = m / 12;
  return `~${y < 10 ? y.toFixed(1).replace(/\.0$/, "") : String(Math.round(y))} years`;
}

function TargetLabel({ viewBox, text }: { viewBox?: { x?: number; y?: number; width?: number }; text: string }) {
  const x = (viewBox?.x ?? 0) + (viewBox?.width ?? 0);
  const y = viewBox?.y ?? 0;
  return (
    <text x={x - 4} y={y - 6} textAnchor="end" fill="var(--accent)" fontSize={10} letterSpacing="0.08em" className="font-mono">
      {text}
    </text>
  );
}

export function GoalFan({ projection, target, startMonth }: { projection: GoalProjection; target: number; startMonth: string }) {
  const { points, reach, assumptions: a } = projection;
  if (points.length < 2) return null;

  // Stacked-area trick: a transparent base up to p10, then the p90−p10 band on top.
  const rows = points.map((p) => ({ ...p, base: p.p10, band: p.p90 - p.p10 }));
  const lastIdx = points[points.length - 1].monthIndex;
  const xTicks: number[] = [];
  for (let i = 0; i <= lastIdx; i += 12) xTicks.push(i);
  if (xTicks.length < 2) xTicks.push(lastIdx);
  const top = Math.max(...points.map((p) => p.p90), target) * 1.08;

  const reachLabel = (m: number | null) => (m === null ? "beyond the horizon" : `${monthShort(monthAt(startMonth, m))} (${approxYears(m)})`);

  const chart = (
    <>
      <div className="h-64 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={rows} margin={{ top: 16, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis
              dataKey="monthIndex"
              type="number"
              domain={[0, lastIdx]}
              ticks={xTicks}
              tickFormatter={(i: number) => monthShort(monthAt(startMonth, i))}
              tick={AXIS_TICK}
              axisLine={{ stroke: "var(--axis)" }}
              tickLine={false}
            />
            <YAxis domain={[0, top]} tickFormatter={(v: number) => inrCompact(v)} tick={AXIS_TICK} axisLine={false} tickLine={false} width={58} />
            <Tooltip
              cursor={{ stroke: "var(--axis)" }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const p = payload[0].payload as GoalFanPoint;
                return (
                  <TooltipBox
                    title={monthLabel(monthAt(startMonth, p.monthIndex))}
                    rows={[
                      { label: "Optimistic (90th)", value: inr(p.p90) },
                      { color: "var(--accent)", label: "Median", value: inr(p.p50) },
                      { label: "Cautious (10th)", value: inr(p.p10) },
                    ]}
                  />
                );
              }}
            />
            <Area stackId="fan" dataKey="base" stroke="none" fill="transparent" isAnimationActive animationDuration={900} />
            <Area stackId="fan" dataKey="band" stroke="none" fill="var(--accent)" fillOpacity={0.1} isAnimationActive animationDuration={900} />
            <Line type="monotone" dataKey="p50" stroke="var(--accent)" strokeWidth={1.8} dot={false} isAnimationActive animationDuration={900} />
            <ReferenceLine y={target} stroke="var(--accent)" strokeDasharray="5 4" label={<TargetLabel text={`TARGET ${inrCompact(target)}`} />} />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <p className="mt-3 text-[12px] text-muted tnum">
        {reach.p50 !== null ? (
          <>
            Median path reaches the goal around <span className="font-medium text-ink">{monthShort(monthAt(startMonth, reach.p50))}</span> ({approxYears(reach.p50)})
          </>
        ) : (
          <>Median path stays beyond the horizon</>
        )}
        {" · "}cautious path {reachLabel(reach.p10)}
        {" · "}optimistic {reachLabel(reach.p90)}
      </p>
      <p className="mt-1.5 font-mono text-[11px] text-muted">
        {a.annualReturnPct.toFixed(1)}% p.a. · {a.annualVolPct.toFixed(1)}% volatility · {inrCompact(a.monthly)}/month ·{" "}
        {a.source === "history" ? `from your ${a.months} months` : "default assumptions (short history)"} · projection, not advice
      </p>
    </>
  );

  const tableRows = points.filter((p, i) => i % 6 === 0 || i === points.length - 1);
  const table = (
    <table className={tableCls.table}>
      <thead>
        <tr>
          <th className={tableCls.th}>Month</th>
          <th className={tableCls.thR}>Cautious (10th)</th>
          <th className={tableCls.thR}>Median</th>
          <th className={tableCls.thR}>Optimistic (90th)</th>
        </tr>
      </thead>
      <tbody>
        {tableRows.map((p) => (
          <tr key={p.monthIndex}>
            <td className={tableCls.td}>{monthShort(monthAt(startMonth, p.monthIndex))}</td>
            <td className={`${tableCls.td} text-right text-ink-2`}>{inr(p.p10)}</td>
            <td className={`${tableCls.td} text-right font-medium`}>{inr(p.p50)}</td>
            <td className={`${tableCls.td} text-right text-ink-2`}>{inr(p.p90)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartShell
      title="The goal line"
      subtitle={"Projected from your own history's return and volatility — a range, never a promise."}
      chart={chart}
      table={table}
    />
  );
}
