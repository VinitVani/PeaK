import { inrCompact, pct } from "@/lib/format";
import { ASSET_CLASS_LABELS, type AssetClass } from "@/lib/types";

type Row = { assetClass: AssetClass; value: number; pct: number; target?: number };

/**
 * Part-to-whole as a single stacked bar plus one row per class with the
 * current share and (if set) a target tick. Pure HTML — no chart lib needed.
 */
export function AllocationBars({ rows }: { rows: Row[] }) {
  if (rows.length === 0) return <p className="text-[13px] text-muted">No data yet.</p>;
  return (
    <div>
      <div className="flex h-2.5 rounded-full overflow-hidden gap-[2px]" aria-hidden>
        {rows.map((r) => (
          <div key={r.assetClass} style={{ width: `${r.pct}%`, background: `var(--c-${r.assetClass})` }} />
        ))}
      </div>
      <ul className="mt-5 divide-y divide-line">
        {rows.map((r) => {
          const drift = r.target !== undefined ? r.pct - r.target : null;
          return (
            <li key={r.assetClass} className="py-3 first:pt-0 last:pb-0 text-[13px]">
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 font-medium">
                  <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: `var(--c-${r.assetClass})` }} />
                  {ASSET_CLASS_LABELS[r.assetClass]}
                </span>
                <span className="tnum">
                  <span className="font-semibold">{pct(r.pct)}</span>
                  <span className="text-muted"> · {inrCompact(r.value)}</span>
                </span>
              </div>
              <div className="relative h-1.5 mt-2 rounded-full bg-surface-3">
                <div
                  className="absolute inset-y-0 left-0 rounded-full"
                  style={{ width: `${Math.min(100, r.pct)}%`, background: `var(--c-${r.assetClass})` }}
                />
                {r.target !== undefined && (
                  <div
                    aria-hidden
                    title={`Target ${pct(r.target, 0)}`}
                    className="absolute -top-[3px] w-0.5 h-3 bg-ink rounded-sm"
                    style={{ left: `${Math.min(100, r.target)}%` }}
                  />
                )}
              </div>
              {r.target !== undefined && (
                <p className="text-[11.5px] text-muted mt-1.5 tnum">
                  Target {pct(r.target, 0)}
                  {drift !== null && Math.abs(drift) >= 1 && (
                    <span className={Math.abs(drift) >= 5 ? "text-warn" : ""}>
                      {" "}· {drift > 0 ? "over" : "under"} by {pct(Math.abs(drift))}
                    </span>
                  )}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
