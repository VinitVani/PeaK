"use client";

import Link from "next/link";
import { Bar, BarChart, Cell, LabelList, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { inr, inrCompact, inrDelta, pctDelta } from "@/lib/format";
import { ASSET_CLASS_LABELS, type AssetClass } from "@/lib/types";
import { AXIS_TICK, ChartShell, EndLabel, Legend, NameTick, TooltipBox, zeroTicks } from "./chart-shell";

const NAME_WIDTH = 132;

export type MoveRow = {
  id: number;
  name: string;
  assetClass: string;
  start: number | null; // value at the start of the window (or cost, for "gain since purchase")
  end: number;
  change: number;
  pct: number | null; // the holding's own move
  note?: string; // e.g. "NAV 24 Sep" when a row's price is from another day
};

/** One tile's "who contributed how much", already normalised on the server. */
export type Breakdown = {
  key: string;
  title: string;
  subtitle: string;
  total: number;
  pct: number | null; // share of the whole portfolio
  range: string; // e.g. "18 Sep → 25 Sep"
  rows: MoveRow[]; // every holding, moved or not
  flows: number; // new money excluded from `total`
  startLabel: string;
  endLabel: string;
  changeLabel: string;
};

const sign = (v: number, text: string) => (/[1-9]/.test(text) ? (v > 0 ? "text-good" : v < 0 ? "text-bad" : "") : "");

/**
 * Each holding's rupee contribution to one tile's number, ranked by size, plus the split
 * by asset class. Holdings that didn't move are listed too, so every asset is accounted for.
 */
export function MoveBreakdown({ b }: { b: Breakdown }) {
  const moved = b.rows.filter((r) => Math.abs(r.change) >= 0.5).sort((x, y) => Math.abs(y.change) - Math.abs(x.change));
  const still = b.rows.filter((r) => Math.abs(r.change) < 0.5);

  const shown = moved.slice(0, 14);
  const rest = moved.slice(14);
  // UI-14: keyed by holding id so duplicate names never merge.
  const data = [
    ...shown.map((r) => ({ key: String(r.id), name: r.name, change: r.change, pct: r.pct, note: r.note })),
    ...(rest.length ? [{ key: "others", name: `${rest.length} others`, change: rest.reduce((s, r) => s + r.change, 0), pct: null as number | null, note: undefined }] : []),
  ];
  const nameByKey = new Map(data.map((d) => [d.key, d.name]));
  const { domain, ticks } = zeroTicks(data.map((d) => d.change)); // FMT-05: the zero line is labelled ₹0
  const height = Math.max(120, data.length * 26 + 28);
  const ups = moved.filter((r) => r.change > 0).length;
  const downs = moved.filter((r) => r.change < 0).length;
  // CALC-11: shares of gross movement (they add up to 100%).
  const gross = moved.reduce((s, r) => s + Math.abs(r.change), 0);
  const shareOf = (v: number) => (gross > 0 ? `${Math.round((Math.abs(v) / gross) * 100)}%` : "—");

  const classTotals = new Map<string, number>();
  for (const r of moved) classTotals.set(r.assetClass, (classTotals.get(r.assetClass) ?? 0) + r.change);
  const byClass = Array.from(classTotals, ([assetClass, change]) => ({ assetClass, change }))
    .filter((c) => Math.abs(c.change) >= 0.5)
    .sort((x, y) => Math.abs(y.change) - Math.abs(x.change));

  const summary = (
    <div className="mb-3">
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className={`font-display num-display text-[23px] font-semibold tracking-[-0.01em] ${sign(b.total, inrDelta(b.total))}`}>{inrDelta(b.total)}</span>
        {b.pct !== null && <span className={`text-[13px] font-medium tnum ${sign(b.pct, pctDelta(b.pct))}`}>{pctDelta(b.pct)}</span>}
        <span className="text-[12.5px] text-muted">
          {b.range} · {ups} up · {downs} down
          {Math.abs(b.flows) >= 1 ? ` · ${inrDelta(b.flows)} new money excluded` : ""}
        </span>
      </div>
      {byClass.length > 0 && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[12.5px] tnum">
          {byClass.map((c) => (
            <span key={c.assetClass} className="inline-flex items-center gap-1.5">
              <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: `var(--c-${c.assetClass})` }} />
              <span className="text-ink-2">{ASSET_CLASS_LABELS[c.assetClass as AssetClass] ?? c.assetClass}</span>
              <span className={`font-medium ${sign(c.change, inrDelta(c.change))}`}>{inrDelta(c.change)}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );

  const stillNote = still.length > 0 && (
    <p className="text-[12.5px] text-muted mt-3">
      <span className="text-ink-2 font-medium">Didn&apos;t move ({still.length}):</span> {still.map((r) => r.name).join(", ")}
    </p>
  );

  const chart = (
    <div>
      {summary}
      {data.length === 0 ? (
        <p className="text-[13px] text-muted py-6 text-center">Nothing moved in this window.</p>
      ) : (
        <div style={{ height }} className="w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={data} layout="vertical" margin={{ top: 4, right: 64, left: 0, bottom: 0 }} barCategoryGap={5}>
              <XAxis type="number" domain={domain} ticks={ticks} tickFormatter={(v: number) => (v === 0 ? "₹0" : inrCompact(v, 1))} tick={AXIS_TICK} axisLine={false} tickLine={false} />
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
                  const r = payload[0].payload as (typeof data)[number];
                  return (
                    <TooltipBox
                      title={r.name}
                      rows={[
                        { label: b.changeLabel, value: inrDelta(r.change) },
                        ...(r.pct !== null ? [{ label: "Own move", value: pctDelta(r.pct) }] : []),
                        { label: "Share of movement", value: shareOf(r.change) },
                        ...(r.note ? [{ label: "Price from", value: r.note }] : []),
                      ]}
                    />
                  );
                }}
              />
              <Bar dataKey="change" radius={4} isAnimationActive={false} maxBarSize={16}>
                {data.map((d) => (
                  <Cell key={d.key} fill={d.change >= 0 ? "var(--c-pos)" : "var(--c-neg)"} />
                ))}
                <LabelList dataKey="change" content={(p) => <EndLabel {...(p as object)} format={inrDelta} />} />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
      {stillNote}
    </div>
  );

  const table = (
    <div>
      {summary}
      <div className="overflow-x-auto">
        <table className="w-full text-[13px] tnum">
          <thead>
            <tr className="border-b border-line">
              <th className="label text-left py-2 px-2">Holding</th>
              <th className="label text-right py-2 px-2">{b.startLabel}</th>
              <th className="label text-right py-2 px-2">{b.endLabel}</th>
              <th className="label text-right py-2 px-2">{b.changeLabel}</th>
              <th className="label text-right py-2 px-2">Own move</th>
              <th className="label text-right py-2 px-2">Share of movement</th>
            </tr>
          </thead>
          <tbody>
            {[...moved, ...still].map((r) => (
              <tr key={r.id} className="border-b border-line last:border-0">
                <td className="py-2 px-2">
                  <span className="inline-flex items-center gap-1.5">
                    <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ background: `var(--c-${r.assetClass})` }} />
                    <Link
                      href={`/holdings/${r.id}`}
                      className="hover:text-accent transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {r.name}
                    </Link>
                  </span>
                  {r.note && <span className="block text-[11.5px] text-muted pl-3.5">{r.note}</span>}
                </td>
                <td className="text-right py-2 px-2 text-ink-2">{r.start === null ? "—" : inr(r.start)}</td>
                <td className="text-right py-2 px-2">{inr(r.end)}</td>
                <td className={`text-right py-2 px-2 font-medium ${sign(r.change, inrDelta(r.change))}`}>{inrDelta(r.change)}</td>
                <td className="text-right py-2 px-2">{r.pct === null ? "—" : pctDelta(r.pct)}</td>
                <td className="text-right py-2 px-2 text-ink-2">{Math.abs(r.change) >= 0.5 ? shareOf(r.change) : "—"}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-line-strong font-semibold">
              <td className="py-2 px-2" colSpan={3}>
                Whole portfolio
              </td>
              <td className={`text-right py-2 px-2 ${sign(b.total, inrDelta(b.total))}`}>{inrDelta(b.total)}</td>
              <td className="text-right py-2 px-2">{b.pct === null ? "—" : pctDelta(b.pct)}</td>
              <td className="text-right py-2 px-2">{gross > 0 ? "100%" : "—"}</td>
            </tr>
            {Math.abs(b.flows) >= 1 && (
              <tr>
                <td className="py-2 px-2 text-muted" colSpan={3}>
                  New money (not counted above)
                </td>
                <td className="text-right py-2 px-2 text-muted">{inrDelta(b.flows)}</td>
                <td colSpan={2} />
              </tr>
            )}
          </tfoot>
        </table>
      </div>
    </div>
  );

  return (
    <ChartShell
      title={b.title}
      subtitle={b.subtitle}
      chart={chart}
      table={table}
      legend={
        <Legend
          items={[
            { color: "var(--c-pos)", label: "Added value" },
            { color: "var(--c-neg)", label: "Lost value" },
          ]}
        />
      }
    />
  );
}
