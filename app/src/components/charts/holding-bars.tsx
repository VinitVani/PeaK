"use client";

import { Bar, BarChart, Cell, LabelList, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { inrDelta, pctDelta } from "@/lib/format";
import { AXIS_TICK, ChartShell, EndLabel, Legend, NameTick, tickDecimals, TooltipBox, zeroTicks } from "./chart-shell";

export type BarRow = { id: number; name: string; pct: number; amount: number; sub?: string };

const NAME_WIDTH = 132;

/**
 * Ranked horizontal diverging bars: one row per holding, % change, blue up / red down.
 * Used for "gain since purchase" and "today's move".
 * UI-14: rows are keyed by holding id, so two holdings with the same name stay separate.
 */
export function HoldingBars({
  title,
  subtitle,
  rows,
  amountLabel,
  posLabel = "Up",
  negLabel = "Down",
}: {
  title: string;
  subtitle?: string;
  rows: BarRow[];
  amountLabel: string;
  posLabel?: string;
  negLabel?: string;
}) {
  const data = [...rows].sort((a, b) => b.pct - a.pct).map((r) => ({ ...r, key: String(r.id) }));
  const nameByKey = new Map(data.map((r) => [r.key, r.name]));
  const height = Math.max(120, data.length * 26 + 28);
  // FMT-06: nice zero-anchored ticks, with just enough decimals to print each one exactly.
  const { domain, ticks } = zeroTicks(data.map((r) => r.pct));
  const decimals = tickDecimals(ticks);
  const axisPct = (v: number) => (v === 0 ? "0%" : `${v > 0 ? "+" : "−"}${Math.abs(v).toFixed(decimals)}%`);

  const chart =
    data.length === 0 ? (
      <p className="text-[13px] text-muted py-6 text-center">Nothing to show yet.</p>
    ) : (
      <div style={{ height }} className="w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart data={data} layout="vertical" margin={{ top: 4, right: 52, left: 0, bottom: 0 }} barCategoryGap={5}>
            <XAxis type="number" domain={domain} ticks={ticks} tickFormatter={axisPct} tick={AXIS_TICK} axisLine={false} tickLine={false} />
            <YAxis
              type="category"
              dataKey="key"
              width={NAME_WIDTH}
              tick={(p: { x?: number | string; y?: number | string; payload?: { value?: unknown } }) => <NameTick x={p.x} y={p.y} label={nameByKey.get(String(p.payload?.value)) ?? ""} />}
              axisLine={false}
              tickLine={false}
              interval={0}
            />
            <ReferenceLine x={0} stroke="var(--axis)" />
            <Tooltip
              cursor={{ fill: "var(--surface-2)" }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const r = payload[0].payload as BarRow;
                return (
                  <TooltipBox
                    title={r.name}
                    rows={[
                      { label: "Change", value: pctDelta(r.pct) },
                      { label: amountLabel, value: inrDelta(r.amount) },
                      ...(r.sub ? [{ label: "Value", value: r.sub }] : []),
                    ]}
                  />
                );
              }}
            />
            <Bar dataKey="pct" radius={4} isAnimationActive={false} maxBarSize={16}>
              {data.map((r) => (
                <Cell key={r.key} fill={r.pct >= 0 ? "var(--c-pos)" : "var(--c-neg)"} />
              ))}
              <LabelList dataKey="pct" content={(p) => <EndLabel {...(p as object)} format={pctDelta} />} />
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>
    );

  const table = (
    <table className="w-full text-[13px] tnum">
      <thead>
        <tr className="border-b border-line">
          <th className="label text-left py-2 px-2">Holding</th>
          <th className="label text-right py-2 px-2">Change</th>
          <th className="label text-right py-2 px-2">{amountLabel}</th>
        </tr>
      </thead>
      <tbody>
        {data.map((r) => (
          <tr key={r.key} className="border-b border-line last:border-0">
            <td className="py-2 px-2">{r.name}</td>
            <td className={`text-right py-2 px-2 ${/[1-9]/.test(pctDelta(r.pct)) ? (r.pct > 0 ? "text-good" : "text-bad") : ""}`}>{pctDelta(r.pct)}</td>
            <td className="text-right py-2 px-2">{inrDelta(r.amount)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return (
    <ChartShell
      title={title}
      subtitle={subtitle}
      chart={chart}
      table={table}
      legend={
        <Legend
          items={[
            { color: "var(--c-pos)", label: posLabel },
            { color: "var(--c-neg)", label: negLabel },
          ]}
        />
      }
    />
  );
}
