"use client";

import { Bar, BarChart, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { inrCompact, inrDelta } from "@/lib/format";
import { AXIS_TICK, ChartShell, NameTick, TooltipBox, tableCls } from "./chart-shell";

/**
 * Contribution waterfall: exactly which holdings built this window's move, in rupee
 * steps from zero to the total. Winners step up, losers step down; the closing bar
 * is the number the KPI shows, so the two always reconcile.
 */

export type WaterfallRow = { name: string; change: number };

export function WaterfallChart({ rows, title, subtitle, range }: { rows: WaterfallRow[]; title: string; subtitle: string; range?: string }) {
  if (rows.length === 0) return null;
  const total = rows.reduce((t, r) => t + r.change, 0);

  // Cumulative base for each step; the final "Net move" bar runs from 0.
  const data: { name: string; base: number; span: number; change: number; kind: "up" | "down" | "net" }[] = [];
  for (let i = 0, start = 0; i < rows.length; i++) {
    const r = rows[i];
    const end = start + r.change;
    data.push({ name: r.name, base: Math.min(start, end), span: Math.abs(r.change), change: r.change, kind: r.change >= 0 ? "up" : "down" });
    start = end;
  }
  data.push({ name: "Net move", base: Math.min(0, total), span: Math.abs(total), change: total, kind: "net" });

  const height = Math.max(180, data.length * 34 + 30);

  const chart = (
    <div style={{ height }}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} layout="vertical" margin={{ top: 4, right: 70, bottom: 0, left: 8 }} barCategoryGap={7}>
          <XAxis type="number" tick={AXIS_TICK} tickFormatter={(v: number) => inrCompact(v)} axisLine={{ stroke: "var(--axis)" }} tickLine={false} />
          <YAxis
            type="category"
            dataKey="name"
            width={148}
            tickLine={false}
            axisLine={false}
            tick={(p) => <NameTick {...p} label={String(data[p.index as number]?.name ?? "")} max={19} />}
          />
          <ReferenceLine x={0} stroke="var(--axis)" />
          <Tooltip
            cursor={{ fill: "var(--surface-2)" }}
            content={({ active, payload }) => {
              const d = active && payload?.length ? (payload[0].payload as (typeof data)[number]) : null;
              return d ? <TooltipBox title={d.name} rows={[{ label: d.kind === "net" ? "Net market move" : "Contribution", value: inrDelta(d.change) }]} /> : null;
            }}
          />
          {/* invisible riser + visible step */}
          <Bar dataKey="base" stackId="w" fill="transparent" isAnimationActive={false} />
          <Bar dataKey="span" stackId="w" radius={2} isAnimationActive animationDuration={800}>
            {data.map((d, i) => (
              <Cell key={i} fill={d.kind === "net" ? "var(--accent)" : d.kind === "up" ? "var(--good)" : "var(--bad)"} fillOpacity={d.kind === "net" ? 0.9 : 0.75} />
            ))}
            {/* value labels at the outer end */}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );

  const table = (
    <table className={tableCls.table}>
      <thead>
        <tr>
          <th className={tableCls.th}>Holding</th>
          <th className={tableCls.thR}>Contribution</th>
        </tr>
      </thead>
      <tbody>
        {data.map((d) => (
          <tr key={d.name} className={d.kind === "net" ? "font-medium" : ""}>
            <td className={tableCls.td}>{d.name}</td>
            <td className={`${tableCls.td} text-right ${d.change >= 0 ? "text-good" : "text-bad"}`}>{inrDelta(d.change)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return <ChartShell title={title} subtitle={`${subtitle}${range ? ` · ${range}` : ""}`} chart={chart} table={table} />;
}
