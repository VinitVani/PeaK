"use client";

import { Area, AreaChart, CartesianGrid, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import type { MonthTotals } from "@/lib/finance";
import { inr, inrCompact, monthLabel, monthShort } from "@/lib/format";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, type AssetClass } from "@/lib/types";
import { AXIS_TICK, ChartShell, Legend, TooltipBox } from "./chart-shell";

type Row = { month: string; invested: number; value: number } & Record<AssetClass, number>;

export function NetWorthChart({ series }: { series: MonthTotals[] }) {
  const classes = ASSET_CLASSES.filter((c) => series.some((s) => s.byClass[c] > 0));
  const data: Row[] = series.map((s) => ({ month: s.month, invested: s.invested, value: s.value, ...s.byClass }));

  const legend = (
    <Legend
      items={[
        ...classes.map((c) => ({ color: `var(--c-${c})`, label: ASSET_CLASS_LABELS[c] })),
        { color: "var(--ink-2)", label: "Amount invested", line: true },
      ]}
    />
  );

  const chart = (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--grid)" />
          <XAxis dataKey="month" tickFormatter={monthShort} tick={AXIS_TICK} axisLine={{ stroke: "var(--axis)" }} tickLine={false} minTickGap={24} />
          <YAxis tickFormatter={(v: number) => inrCompact(v, 1)} tick={AXIS_TICK} axisLine={false} tickLine={false} width={64} />
          <Tooltip
            cursor={{ stroke: "var(--axis)" }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const r = payload[0].payload as Row;
              return (
                <TooltipBox
                  title={monthLabel(r.month)}
                  rows={[
                    { label: "Net worth", value: inr(r.value) },
                    { label: "Invested", value: inr(r.invested) },
                    ...classes.map((c) => ({ color: `var(--c-${c})`, label: ASSET_CLASS_LABELS[c], value: inr(r[c]) })),
                  ]}
                />
              );
            }}
          />
          {classes.map((c) => (
            <Area
              key={c}
              type="monotone"
              dataKey={c}
              stackId="v"
              stroke="var(--surface)"
              strokeWidth={2}
              fill={`var(--c-${c})`}
              fillOpacity={0.9}
              isAnimationActive={false}
            />
          ))}
          <Line type="monotone" dataKey="invested" stroke="var(--ink-2)" strokeWidth={2} dot={false} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );

  const table = (
    <table className="w-full text-[13px] tnum">
      <thead>
        <tr className="border-b border-line">
          <th className="label text-left py-2 px-2">Month</th>
          <th className="label text-right py-2 px-2">Invested</th>
          <th className="label text-right py-2 px-2">Net worth</th>
          {classes.map((c) => (
            <th key={c} className="label text-right py-2 px-2">
              {ASSET_CLASS_LABELS[c]}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {data.map((r) => (
          <tr key={r.month} className="border-b border-line last:border-0">
            <td className="py-2 px-2">{monthLabel(r.month)}</td>
            <td className="text-right py-2 px-2">{inr(r.invested)}</td>
            <td className="text-right py-2 px-2 font-medium">{inr(r.value)}</td>
            {classes.map((c) => (
              <td key={c} className="text-right py-2 px-2">
                {inr(r[c])}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartShell
      title="Net worth over time"
      subtitle="Stacked by asset class; the line is total money you have put in."
      chart={chart}
      table={table}
      legend={legend}
    />
  );
}
