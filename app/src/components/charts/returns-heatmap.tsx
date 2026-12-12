import { ChartShell, tableCls } from "./chart-shell";
import { pctDelta } from "@/lib/format";

/**
 * Monthly market-move heatmap: years down, months across, each cell tinted by that
 * month's market gain or loss (flows excluded — this is performance, not deposits).
 * The point is pattern: streaks, rough quarters, your best and worst months, at a
 * single glance. Server-rendered; color carries magnitude but the number is printed
 * in every cell, so color is never the only cue.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const CAP = 4; // |4%| in a month = full tint

function cellStyle(p: number | null): React.CSSProperties {
  if (p === null) return { background: "transparent" };
  const strength = Math.round(Math.min(Math.abs(p) / CAP, 1) * 80);
  const tone = p >= 0 ? "var(--good)" : "var(--bad)";
  return { background: `color-mix(in oklab, ${tone} ${strength * 0.35}%, var(--surface-2))` };
}

export function ReturnsHeatmap({ cells }: { cells: { month: string; pct: number | null }[] }) {
  const byKey = new Map(cells.map((c) => [c.month, c.pct]));
  const years = Array.from(new Set(cells.map((c) => c.month.slice(0, 4)))).sort();
  const best = cells.reduce<{ month: string; pct: number } | null>((a, c) => (c.pct !== null && (!a || c.pct > a.pct) ? { month: c.month, pct: c.pct } : a), null);
  const worst = cells.reduce<{ month: string; pct: number } | null>((a, c) => (c.pct !== null && (!a || c.pct < a.pct) ? { month: c.month, pct: c.pct } : a), null);

  const chart = (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[560px] border-separate" style={{ borderSpacing: 3 }}>
        <thead>
          <tr>
            <th className="label text-left pr-2 pb-1 font-normal" scope="col">
              <span className="sr-only">Year</span>
            </th>
            {MONTHS.map((m) => (
              <th key={m} className="label pb-1 font-normal text-center" scope="col">
                {m[0]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {years.map((y) => (
            <tr key={y}>
              <th className="label text-left pr-2 font-normal" scope="row">
                {y}
              </th>
              {MONTHS.map((_, i) => {
                const key = `${y}-${String(i + 1).padStart(2, "0")}`;
                const p = byKey.has(key) ? byKey.get(key)! : null;
                const known = byKey.has(key);
                return (
                  <td key={key} className="rounded-[5px] h-9 min-w-9 text-center align-middle" style={cellStyle(known ? p : null)}>
                    {known ? (
                      <span className={`tnum text-[10.5px] font-medium ${p === null ? "text-muted" : p >= 0 ? "text-good" : "text-bad"}`}>
                        {p === null ? "·" : pctDelta(p).replace("+", "+").replace("%", "")}
                      </span>
                    ) : (
                      <span className="text-muted/40 text-[10px]" aria-hidden>
                        ·
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {(best || worst) && (
        <p className="mt-3 text-[12px] text-muted">
          {best && (
            <>
              Best month <span className="text-good font-medium tnum">{pctDelta(best.pct)}</span>
            </>
          )}
          {best && worst && " · "}
          {worst && (
            <>
              worst <span className="text-bad font-medium tnum">{pctDelta(worst.pct)}</span>
            </>
          )}
          <span> · market movement only, new money excluded</span>
        </p>
      )}
    </div>
  );

  const table = (
    <table className={tableCls.table}>
      <thead>
        <tr>
          <th className={tableCls.th}>Month</th>
          <th className={tableCls.thR}>Market move</th>
        </tr>
      </thead>
      <tbody>
        {cells.map((c) => (
          <tr key={c.month}>
            <td className={tableCls.td}>{c.month}</td>
            <td className={`${tableCls.td} text-right ${c.pct === null ? "text-muted" : c.pct >= 0 ? "text-good" : "text-bad"}`}>{c.pct === null ? "—" : pctDelta(c.pct)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );

  return <ChartShell title="Monthly rhythm" subtitle="Each month's market move — green months, red months, and the streaks between them." chart={chart} table={table} />;
}
