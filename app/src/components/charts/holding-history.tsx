"use client";

import { useState } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { HoldingDailyPoint } from "@/lib/daily";
import { dateShort, inr, inrCompact, inrDelta } from "@/lib/format";
import { AXIS_TICK, ChartShell, Legend, TooltipBox, tableCls } from "./chart-shell";

type Mode = "value" | "performance";

/**
 * One holding's last ~90 days: the rupee value day by day, with a brass marker on
 * every day money moved in or out (SIPs, top-ups, withdrawals). The Performance
 * view swaps in the flow-free index (DAILY-02), so SIP-heavy holdings show what
 * the market did rather than what the bank balance did.
 */
export function HoldingHistory({ series }: { series: HoldingDailyPoint[] }) {
  const [mode, setMode] = useState<Mode>("value");
  // The line draws in once on first mount; switching views swaps data without a redraw.
  const [animate, setAnimate] = useState(true);
  const pickMode = (m: Mode) => {
    setAnimate(false);
    setMode(m);
  };

  const flowDays = series.filter((p) => Math.abs(p.flow) >= 1).length;
  const dataKey = mode === "value" ? "value" : "index";

  const modeTabs = (
    <div className="flex rounded-lg bg-surface-3 p-0.5 font-mono text-[10.5px] uppercase tracking-[0.08em] font-medium" role="tablist" aria-label="View">
      {(["value", "performance"] as const).map((m) => (
        <button
          key={m}
          type="button"
          role="tab"
          aria-selected={mode === m}
          onClick={() => pickMode(m)}
          className={`px-2.5 py-1 rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${mode === m ? "bg-surface text-ink shadow-sm" : "text-ink-2 hover:text-ink"}`}
        >
          {m}
        </button>
      ))}
    </div>
  );

  // Brass marker on days where money moved; ordinary days draw no dot.
  const flowDot = (props: unknown) => {
    const { key, cx, cy, payload } = props as { key?: string; cx?: number; cy?: number; payload: HoldingDailyPoint };
    if (cx === undefined || cy === undefined || Math.abs(payload.flow) < 1) return <g key={key} />;
    return <circle key={key} cx={cx} cy={cy} r={3} fill="var(--accent)" stroke="var(--surface)" strokeWidth={1} />;
  };

  const chart = (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <span className="font-mono text-[11px] text-muted tnum">
          {series.length} day{series.length === 1 ? "" : "s"}
          {flowDays > 0 ? ` · ${flowDays} day${flowDays === 1 ? "" : "s"} with money in or out` : ""}
        </span>
        {modeTabs}
      </div>
      {series.length < 2 ? (
        // UI-06: a single point draws nothing — say so instead of showing a blank chart.
        <div className="h-56 w-full flex items-center justify-center text-[13px] text-muted text-center px-6">
          Only one daily value so far. The line appears after the next capture.
        </div>
      ) : (
        <div className="h-56 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={series} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke="var(--grid)" />
              <XAxis dataKey="date" tickFormatter={(d: string) => dateShort(d)} tick={AXIS_TICK} axisLine={{ stroke: "var(--axis)" }} tickLine={false} minTickGap={32} />
              <YAxis
                domain={["auto", "auto"]}
                tickFormatter={(v: number) => (mode === "value" ? inrCompact(v, 1) : v.toFixed(0))}
                tick={AXIS_TICK}
                axisLine={false}
                tickLine={false}
                width={mode === "value" ? 56 : 40}
              />
              {mode === "performance" && <ReferenceLine y={100} stroke="var(--axis)" />}
              <Tooltip
                cursor={{ stroke: "var(--axis)" }}
                content={({ active, payload }) => {
                  if (!active || !payload?.length) return null;
                  const p = payload[0].payload as HoldingDailyPoint;
                  return (
                    <TooltipBox
                      title={dateShort(p.date)}
                      rows={[
                        { color: "var(--c-pos)", label: "Value", value: inr(p.value) },
                        { label: "Market move", value: inrDelta(p.market) },
                        ...(Math.abs(p.flow) >= 1 ? [{ color: "var(--accent)", label: p.flow > 0 ? "Added" : "Withdrawn", value: inrDelta(p.flow) }] : []),
                        ...(mode === "performance" ? [{ label: "Index", value: p.index.toFixed(2) }] : []),
                      ]}
                    />
                  );
                }}
              />
              <Line
                type="monotone"
                dataKey={dataKey}
                stroke="var(--c-pos)"
                strokeWidth={2.25}
                dot={flowDot}
                activeDot={{ r: 3.5, fill: "var(--c-pos)", stroke: "var(--surface)" }}
                isAnimationActive={animate}
                animationDuration={900}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );

  const table = (
    <div className="max-h-72 overflow-y-auto">
      <table className={tableCls.table}>
        <thead>
          <tr>
            <th className={tableCls.th}>Date</th>
            <th className={tableCls.thR}>Value</th>
            <th className={tableCls.thR}>Money in/out</th>
            <th className={tableCls.thR}>Market move</th>
          </tr>
        </thead>
        <tbody>
          {[...series].reverse().map((p) => (
            <tr key={p.date}>
              <td className={tableCls.td}>{dateShort(p.date)}</td>
              <td className={`${tableCls.td} text-right font-medium`}>{inr(p.value)}</td>
              <td className={`${tableCls.td} text-right text-ink-2`}>{Math.abs(p.flow) >= 1 ? inrDelta(p.flow) : "—"}</td>
              <td className={`${tableCls.td} text-right`}>{inrDelta(p.market)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <ChartShell
      title="Value, day by day"
      subtitle="Money in and out is marked in brass · Performance is the flow-free line, rebased to 100."
      chart={chart}
      table={table}
      legend={
        <Legend
          items={[
            { color: "var(--c-pos)", label: mode === "value" ? "Value" : "Performance index", line: true },
            ...(flowDays > 0 ? [{ color: "var(--accent)", label: "Money added or withdrawn" }] : []),
          ]}
        />
      }
    />
  );
}
