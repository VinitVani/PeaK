import type { ReactNode } from "react";
import { CountUp } from "./motion";

/**
 * A small radial dial — the brass instrument for single bounded numbers (check-in
 * streak, data coverage). Progress arc + counted-up center figure. The ring is
 * aria-hidden; the number and label carry the meaning.
 */
export function Dial({
  value,
  max,
  label,
  sub,
  size = 92,
}: {
  value: number;
  max: number;
  label: string;
  sub?: ReactNode;
  size?: number;
}) {
  const frac = Math.max(0, Math.min(1, max > 0 ? value / max : 0));
  return (
    <div className="flex items-center gap-4 min-w-0">
      <div className="relative shrink-0 fade-in-late" style={{ width: size, height: size }} aria-hidden>
        <svg viewBox="0 0 100 100" width={size} height={size} className="-rotate-90">
          <circle cx="50" cy="50" r="40" fill="none" stroke="var(--surface-3)" strokeWidth="7" />
          {frac > 0 && (
            <circle
              cx="50"
              cy="50"
              r="40"
              fill="none"
              stroke="var(--accent)"
              strokeWidth="7"
              strokeLinecap="round"
              pathLength={1}
              strokeDasharray={`${frac} 1`}
            />
          )}
        </svg>
        <div className="absolute inset-0 flex items-center justify-center">
          <span className="font-display num-display text-[22px] font-semibold leading-none">
            <CountUp value={value} format="int" duration={900} />
          </span>
        </div>
      </div>
      <div className="min-w-0">
        <div className="label">{label}</div>
        {sub && <div className="mt-1.5 text-[12.5px] text-ink-2 leading-snug">{sub}</div>}
      </div>
    </div>
  );
}
