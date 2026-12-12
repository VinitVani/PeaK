import { inrCompact, pct } from "@/lib/format";

export type MixSegment = { key: string; label: string; value: number; color: string; names: string[] };

/**
 * One segmented bar splitting equity into index products, active funds and
 * direct stocks, with a row per segment. Pure HTML.
 */
export function EquityMix({ segments, total }: { segments: MixSegment[]; total: number }) {
  const live = segments.filter((s) => s.value > 0);
  if (total <= 0 || live.length === 0) return <p className="text-[13px] text-muted">No equity holdings yet.</p>;
  return (
    <div>
      <div className="flex h-2.5 rounded-full overflow-hidden gap-[2px]" aria-hidden>
        {live.map((s) => (
          <div key={s.key} style={{ width: `${(s.value / total) * 100}%`, background: s.color }} />
        ))}
      </div>
      <ul className="mt-4 divide-y divide-line">
        {live.map((s) => (
          <li key={s.key} className="py-2.5 first:pt-0 last:pb-0 text-[13px]">
            <div className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-2 font-medium">
                <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: s.color }} />
                {s.label}
              </span>
              <span className="tnum">
                <span className="font-semibold">{pct((s.value / total) * 100, 0)}</span>
                <span className="text-muted"> · {inrCompact(s.value)}</span>
              </span>
            </div>
            <p className="text-[11.5px] text-muted mt-1 pl-4 truncate" title={s.names.join(", ")}>
              {s.names.join(", ")}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
