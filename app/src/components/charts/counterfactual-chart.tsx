"use client";

import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Delta } from "@/components/ui";
import { dateShort, inr, inrCompact, inrDelta } from "@/lib/format";
import type { Counterfactual } from "@/lib/plan";
import { AXIS_TICK, ChartShell, Legend, TooltipBox, tableCls } from "./chart-shell";

/**
 * The index counterfactual: your real portfolio against "what if every rupee had
 * bought Nifty 50 instead" — same starting value, same days, the same flows credited
 * to both sides. The vertical gap between the lines IS the edge, in rupees; the
 * summary line prints it so nobody has to read it off the chart.
 */
export function CounterfactualChart({ cf }: { cf: Counterfactual }) {
  if (cf.points.length < 2) return null;

  // The two lines sit close together by construction (same start, same flows) — a
  // zero-based axis would flatten the story. Pad the data range ~2% instead.
  const values = cf.points.flatMap((p) => [p.actual, p.index]);
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = Math.max((hi - lo) * 0.02, hi * 0.002, 1);
  const domain: [number, number] = [lo - pad, hi + pad];

  const chart = (
    <>
      <div className="h-64 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={cf.points} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--grid)" />
            <XAxis dataKey="date" tickFormatter={(d: string) => dateShort(d)} tick={AXIS_TICK} axisLine={{ stroke: "var(--axis)" }} tickLine={false} minTickGap={48} />
            <YAxis domain={domain} tickFormatter={(v: number) => inrCompact(v)} tick={AXIS_TICK} axisLine={false} tickLine={false} width={58} />
            <Tooltip
              cursor={{ stroke: "var(--axis)" }}
              content={({ active, payload, label }) => {
                if (!active || !payload?.length) return null;
                const p = payload[0].payload as Counterfactual["points"][number];
                return (
                  <TooltipBox
                    title={dateShort(String(label))}
                    rows={[
                      { color: "var(--c-pos)", label: "Your portfolio", value: inr(p.actual) },
                      { color: "var(--muted)", label: "Index path", value: inr(p.index) },
                      { label: "Difference", value: inrDelta(p.actual - p.index) },
                    ]}
                  />
                );
              }}
            />
            <Line type="monotone" dataKey="index" stroke="var(--muted)" strokeWidth={1.8} strokeDasharray="4 3" dot={false} isAnimationActive animationDuration={900} />
            <Line type="monotone" dataKey="actual" stroke="var(--c-pos)" strokeWidth={1.8} dot={false} isAnimationActive animationDuration={900} />
          </LineChart>
        </ResponsiveContainer>
      </div>
      <p className="mt-3 text-[12px] text-muted tnum">
        Your choices {cf.edge >= 0 ? "earned" : "cost"} you <Delta value={cf.edge} text={inrDelta(cf.edge)} className="font-medium" /> versus the index
        {" · "}
        {dateShort(cf.from)} → {dateShort(cf.to)}
        {" · "}
        {inrDelta(cf.flows)} new money flowed into both
      </p>
    </>
  );

  const table = (
    <div className="max-h-72 overflow-y-auto">
      <table className={tableCls.table}>
        <thead>
          <tr>
            <th className={tableCls.th}>Date</th>
            <th className={tableCls.thR}>Your portfolio</th>
            <th className={tableCls.thR}>Index path</th>
            <th className={tableCls.thR}>Difference</th>
          </tr>
        </thead>
        <tbody>
          {cf.points.map((p) => (
            <tr key={p.date}>
              <td className={tableCls.td}>{dateShort(p.date)}</td>
              <td className={`${tableCls.td} text-right font-medium`}>{inr(p.actual)}</td>
              <td className={`${tableCls.td} text-right text-ink-2`}>{inr(p.index)}</td>
              <td className={`${tableCls.td} text-right`}>{inrDelta(p.actual - p.index)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <ChartShell
      title="You versus the index"
      subtitle="Same money, same days — one line held your portfolio, the other bought Nifty 50 with every rupee."
      chart={chart}
      table={table}
      legend={
        <Legend
          items={[
            { color: "var(--c-pos)", label: "Your portfolio", line: true },
            { color: "var(--muted)", label: "Index path (dashed)", line: true },
          ]}
        />
      }
    />
  );
}
