"use client";

import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { dateShort, pct } from "@/lib/format";
import { AXIS_TICK, ChartShell, TooltipBox, tableCls } from "./chart-shell";

/**
 * Underwater chart: how far below its own peak the portfolio's performance index
 * sits, day by day. Depth and duration of drawdowns are the two numbers loss-aversion
 * actually feels — this makes both visible. Flows are already excluded (it runs on
 * the performance index, not raw value).
 */

export type DrawdownPoint = { date: string; dd: number };

export function DrawdownChart({ data }: { data: DrawdownPoint[] }) {
  if (data.length < 2) return null;
  const min = Math.min(...data.map((d) => d.dd));
  const floor = Math.min(-0.5, min * 1.2);
  // FMT-06 discipline: explicit ticks with just enough decimals that none print alike.
  const ticks = [floor, floor / 2, 0];
  const tickDp = ticks.every((t) => Math.abs(Number(t.toFixed(0)) - t) < 1e-9) ? 0 : 1;
  const current = data[data.length - 1].dd;
  const trough = data.reduce((a, d) => (d.dd < a.dd ? d : a), data[0]);
  const underwaterDays = (() => {
    let n = 0;
    for (let i = data.length - 1; i >= 0 && data[i].dd < -0.05; i--) n++;
    return n;
  })();

  const chart = (
    <>
      <div className="h-44">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 6, right: 8, bottom: 0, left: 0 }}>
            <defs>
              <linearGradient id="dd-fill" x1="0" x2="0" y1="0" y2="1">
                <stop offset="0" stopColor="var(--bad)" stopOpacity={0.06} />
                <stop offset="1" stopColor="var(--bad)" stopOpacity={0.32} />
              </linearGradient>
            </defs>
            <CartesianGrid stroke="var(--grid)" vertical={false} />
            <XAxis dataKey="date" tick={AXIS_TICK} tickFormatter={(d: string) => dateShort(d)} axisLine={{ stroke: "var(--axis)" }} tickLine={false} minTickGap={48} />
            <YAxis domain={[floor, 0]} ticks={ticks} tick={AXIS_TICK} tickFormatter={(v: number) => `${v.toFixed(tickDp)}%`} axisLine={false} tickLine={false} width={44} />
            <Tooltip
              cursor={{ stroke: "var(--axis)" }}
              content={({ active, payload, label }) =>
                active && payload?.length ? <TooltipBox title={dateShort(String(label))} rows={[{ label: "Below peak", value: pct(Math.abs(payload[0].value as number)) }]} /> : null
              }
            />
            <Area type="monotone" dataKey="dd" stroke="var(--bad)" strokeWidth={1.6} fill="url(#dd-fill)" isAnimationActive animationDuration={900} />
          </AreaChart>
        </ResponsiveContainer>
      </div>
      <p className="mt-3 text-[12px] text-muted tnum">
        Now <span className={`font-medium ${current < -0.05 ? "text-bad" : "text-good"}`}>{current < -0.05 ? `${pct(Math.abs(current))} below peak` : "at a peak"}</span>
        {" · "}deepest <span className="font-medium text-bad">{pct(Math.abs(trough.dd))}</span> on {dateShort(trough.date)}
        {underwaterDays > 1 ? ` · ${underwaterDays} days underwater` : ""}
      </p>
    </>
  );

  const table = (
    <div className="max-h-72 overflow-y-auto">
      <table className={tableCls.table}>
        <thead>
          <tr>
            <th className={tableCls.th}>Date</th>
            <th className={tableCls.thR}>Below peak</th>
          </tr>
        </thead>
        <tbody>
          {data.map((d) => (
            <tr key={d.date}>
              <td className={tableCls.td}>{dateShort(d.date)}</td>
              <td className={`${tableCls.td} text-right`}>{d.dd < -0.05 ? `−${pct(Math.abs(d.dd))}` : "0%"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return <ChartShell title="Time underwater" subtitle="Distance below your own high-water mark — how deep drawdowns go, and how long they last." chart={chart} table={table} />;
}
