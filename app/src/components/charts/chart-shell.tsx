"use client";

import { useState, type ReactNode } from "react";

/**
 * Panel wrapper for a chart with a "Chart / Table" toggle so every value is
 * reachable without hover (the WCAG twin). Charts sit on the page surface —
 * no box; the section rule above them does the framing.
 */
export function ChartShell({
  title,
  subtitle,
  chart,
  table,
  legend,
}: {
  title: string;
  subtitle?: string;
  chart: ReactNode;
  table: ReactNode;
  legend?: ReactNode;
}) {
  const [view, setView] = useState<"chart" | "table">("chart");
  return (
    <section className="min-w-0">
      <header className="flex items-start justify-between gap-4 mb-4">
        <div className="min-w-0">
          <h3 className="text-[14.5px] font-semibold tracking-tight">{title}</h3>
          {subtitle && <p className="text-[12.5px] text-ink-2 mt-0.5">{subtitle}</p>}
        </div>
        <div className="flex rounded-lg bg-surface-3 p-0.5 font-mono text-[10.5px] uppercase tracking-[0.08em] font-medium shrink-0" role="tablist">
          {(["chart", "table"] as const).map((v) => (
            <button
              key={v}
              role="tab"
              aria-selected={view === v}
              onClick={() => setView(v)}
              className={`px-2.5 py-1.5 rounded-md transition-colors ${view === v ? "bg-surface text-ink shadow-sm" : "text-ink-2 hover:text-ink"}`}
            >
              {v}
            </button>
          ))}
        </div>
      </header>
      {view === "chart" ? (
        <>
          {chart}
          {legend && <div className="mt-4">{legend}</div>}
        </>
      ) : (
        <div className="overflow-x-auto -mx-1">{table}</div>
      )}
    </section>
  );
}

export function Legend({ items }: { items: { color: string; label: string; line?: boolean }[] }) {
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12px] text-ink-2">
      {items.map((it) => (
        <li key={it.label} className="flex items-center gap-1.5">
          <span
            aria-hidden
            className={it.line ? "inline-block w-3.5 h-0.5 rounded" : "inline-block w-2 h-2 rounded-full"}
            style={{ background: it.color }}
          />
          {it.label}
        </li>
      ))}
    </ul>
  );
}

export function TooltipBox({ title, rows }: { title: string; rows: { color?: string; label: string; value: string }[] }) {
  return (
    <div className="card px-3.5 py-2.5 text-[12px] min-w-[180px]" style={{ boxShadow: "var(--shadow-md)" }}>
      <p className="label mb-2">{title}</p>
      {rows.map((r) => (
        <div key={r.label} className="flex items-center justify-between gap-4 py-0.5">
          <span className="flex items-center gap-1.5 text-ink-2">
            {r.color && <span aria-hidden className="inline-block w-2 h-2 rounded-full" style={{ background: r.color }} />}
            {r.label}
          </span>
          <span className="tnum font-medium">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

export const AXIS_TICK = { fill: "var(--muted)", fontSize: 11 } as const;

export const tableCls = {
  table: "w-full text-[13px] tnum",
  th: "label py-2 px-2 text-left border-b border-line",
  thR: "label py-2 px-2 text-right border-b border-line",
  td: "py-2 px-2 border-b border-line last:border-0",
};

// ---------- Shared axis & label helpers ----------

/** Rounds up to 1, 2, 2.5 or 5 × 10^n. */
export function niceCeil(x: number): number {
  if (!(x > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(x)));
  for (const m of [1, 2, 2.5, 5, 10]) if (x <= m * p * (1 + 1e-9)) return m * p;
  return 10 * p;
}

/**
 * FMT-05 / FMT-06: a domain and ticks that always include 0 — symmetric when values have
 * both signs — so the zero line is labelled "0" and ticks never duplicate.
 */
export function zeroTicks(values: number[], headroom = 1.35): { domain: [number, number]; ticks: number[]; max: number } {
  const maxAbs = Math.max(0, ...values.map((v) => Math.abs(v)));
  const m = niceCeil((maxAbs || 1) * headroom);
  const hasNeg = values.some((v) => v < 0);
  const hasPos = values.some((v) => v > 0) || !hasNeg;
  const ticks = hasNeg && hasPos ? [-m, -m / 2, 0, m / 2, m] : hasNeg ? [-m, -m / 2, 0] : [0, m / 2, m];
  return { domain: [hasNeg ? -m : 0, hasPos ? m : 0], ticks, max: m };
}

/** Fewest decimals (max 3) that print every tick exactly, so labels never round to duplicates. */
export function tickDecimals(ticks: number[]): number {
  for (let d = 0; d < 3; d++) if (ticks.every((t) => Math.abs(Number(t.toFixed(d)) - t) < 1e-9)) return d;
  return 3;
}

type LabelProps = { x?: number | string; y?: number | string; width?: number | string; height?: number | string; value?: unknown };

/** End-of-bar value label on the outer end of the bar, whatever its sign. */
export function EndLabel({ format, ...props }: LabelProps & { format: (v: number) => string }) {
  const x = Number(props.x ?? 0);
  const y = Number(props.y ?? 0);
  const width = Number(props.width ?? 0);
  const height = Number(props.height ?? 0);
  const v = Number(props.value);
  // For negative bars Recharts gives x at the zero line and a negative width.
  const left = Math.min(x, x + width);
  const right = Math.max(x, x + width);
  const neg = v < 0;
  return (
    <text x={neg ? left - 5 : right + 5} y={y + height / 2} dy={4} textAnchor={neg ? "end" : "start"} fill="var(--ink-2)" fontSize={11} style={{ fontVariantNumeric: "tabular-nums" }}>
      {format(v)}
    </text>
  );
}

/** Single-line category tick (Recharts' default wraps long names). */
export function NameTick({ x, y, label, max = 20 }: { x?: number | string; y?: number | string; label: string; max?: number }) {
  return (
    <text x={Number(x ?? 0)} y={Number(y ?? 0)} dy={4} textAnchor="end" fill="var(--ink-2)" fontSize={12}>
      <title>{label}</title>
      {label.length > max ? `${label.slice(0, max - 1)}…` : label}
    </text>
  );
}
