"use client";

import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { MonthTotals } from "@/lib/finance";
import { inrCompact, inrDelta, monthLabel, monthShort } from "@/lib/format";
import { AXIS_TICK, ChartShell, Legend, TooltipBox } from "./chart-shell";

type Row = { month: string; contribution: number; marketGain: number };

/** New money in vs. what the market did, per month. First month has no delta so it's skipped. */
export function ContributionChart({ series }: { series: MonthTotals[] }) {
  const data: Row[] = series
    .filter((s) => s.contribution !== null)
    .map((s) => ({ month: s.month, contribution: s.contribution!, marketGain: s.marketGain! }));

  const legend = (
    <Legend
      items={[
        { color: "var(--c-neutral)", label: "New money in" },
        { color: "var(--c-pos)", label: "Market gain" },
        { color: "var(--c-neg)", label: "Market loss" },
      ]}
    />
  );

  const chart = (
    <div className="h-64 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barGap={2} barCategoryGap="30%">
          <CartesianGrid vertical={false} stroke="var(--grid)" />
          <XAxis dataKey="month" tickFormatter={monthShort} tick={AXIS_TICK} axisLine={{ stroke: "var(--axis)" }} tickLine={false} minTickGap={24} />
          <YAxis tickFormatter={(v: number) => inrCompact(v, 1)} tick={AXIS_TICK} axisLine={false} tickLine={false} width={64} />
          <ReferenceLine y={0} stroke="var(--axis)" />
          <Tooltip
            cursor={{ fill: "var(--surface-2)" }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const r = payload[0].payload as Row;
              return (
                <TooltipBox
                  title={monthLabel(r.month)}
                  rows={[
                    { color: "var(--c-neutral)", label: "New money in", value: inrDelta(r.contribution) },
                    { color: r.marketGain >= 0 ? "var(--c-pos)" : "var(--c-neg)", label: "Market", value: inrDelta(r.marketGain) },
                    { label: "Total change", value: inrDelta(r.contribution + r.marketGain) },
                  ]}
                />
              );
            }}
          />
          <Bar dataKey="contribution" fill="var(--c-neutral)" radius={[4, 4, 0, 0]} isAnimationActive={false} maxBarSize={28} />
          <Bar dataKey="marketGain" radius={[4, 4, 0, 0]} isAnimationActive={false} maxBarSize={28}>
            {data.map((r) => (
              <Cell key={r.month} fill={r.marketGain >= 0 ? "var(--c-pos)" : "var(--c-neg)"} />
            ))}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );

  const table = (
    <table className="w-full text-[13px] tnum">
      <thead>
        <tr className="border-b border-line">
          <th className="label text-left py-2 px-2">Month</th>
          <th className="label text-right py-2 px-2">New money in</th>
          <th className="label text-right py-2 px-2">Market gain / loss</th>
          <th className="label text-right py-2 px-2">Total change</th>
        </tr>
      </thead>
      <tbody>
        {data.map((r) => (
          <tr key={r.month} className="border-b border-line last:border-0">
            <td className="py-2 px-2">{monthLabel(r.month)}</td>
            {/* FMT-08: signed values use the same "−₹8,994" / "+₹1.2L" formatting as the rest
                of the page — inr() emits Intl's ASCII hyphen and no plus sign. */}
            <td className="text-right py-2 px-2">{inrDelta(r.contribution)}</td>
            <td className="text-right py-2 px-2">{inrDelta(r.marketGain)}</td>
            <td className="text-right py-2 px-2 font-medium">{inrDelta(r.contribution + r.marketGain)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartShell
      title="Where each month's change came from"
      subtitle="Net worth change split into fresh contributions and market movement."
      chart={chart}
      table={table}
      legend={legend}
    />
  );
}
