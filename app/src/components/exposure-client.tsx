"use client";

import { Fragment, useActionState, useMemo, useState } from "react";
import { linkLookThroughAction, refreshLookThroughAction, type LookThroughState } from "@/lib/actions";
import { inr, pct } from "@/lib/format";
import { EXPOSURE_KIND_LABELS, KIND_COLOR, type Exposure, type ExposureKind } from "@/lib/lookthrough";
import { IconAlert, IconChevronRight, IconRefresh, IconSearch } from "./icons";
import { Button } from "./ui";

export function RefreshLookThrough({ profileId, label = "Refresh fund portfolios" }: { profileId: string; label?: string }) {
  const [state, action, pending] = useActionState<LookThroughState, FormData>(refreshLookThroughAction, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="profileId" value={profileId} />
      {state.error && !pending && (
        <span role="alert" className="inline-flex items-center gap-1.5 text-[12.5px] text-bad">
          <IconAlert size={14} /> {state.error}
        </span>
      )}
      {pending && (
        <span role="status" className="text-[12.5px] text-muted">
          Matching your funds and fetching their portfolios — about a second per fund.
        </span>
      )}
      <Button type="submit" variant="secondary" disabled={pending}>
        <IconRefresh className={pending ? "animate-spin" : ""} />
        {pending ? "Fetching…" : label}
      </Button>
    </form>
  );
}

/** Paste a Groww page for a holding the matcher couldn't place (or undo a hand-made link). */
export function ManualLink({ profileId, linkKey, manual, isFund }: { profileId: string; linkKey: string; manual: boolean; isFund: boolean }) {
  const [state, action, pending] = useActionState<LookThroughState, FormData>(linkLookThroughAction, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2">
      <input type="hidden" name="profileId" value={profileId} />
      <input type="hidden" name="key" value={linkKey} />
      {manual ? (
        <Button type="submit" name="unlink" value="1" variant="ghost" disabled={pending} className="h-8">
          Undo manual link
        </Button>
      ) : (
        <>
          <input
            name="url"
            required
            placeholder={isFund ? "groww.in/mutual-funds/…" : "groww.in/stocks/…"}
            aria-label="Groww link"
            className="h-8 w-60 max-w-full rounded-lg border border-line-strong bg-surface px-2.5 text-[12.5px]"
          />
          <Button type="submit" variant="secondary" disabled={pending} className="h-8">
            {pending ? "Linking…" : "Link"}
          </Button>
        </>
      )}
      {state.error && !pending && (
        <span role="alert" className="text-[12px] text-bad">
          {state.error}
        </span>
      )}
    </form>
  );
}

const PAGE = 50;

/** The complete register: search, filter by kind, and see which holdings each line comes through. */
export function ExposureList({ rows, total }: { rows: Exposure[]; total: number }) {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<ExposureKind | "all">("all");
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);

  const kinds = useMemo(() => Array.from(new Set(rows.map((r) => r.kind))), [rows]);
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows.filter((r) => (kind === "all" || r.kind === kind) && (!needle || r.name.toLowerCase().includes(needle) || r.via.some((v) => v.name.toLowerCase().includes(needle))));
  }, [rows, q, kind]);
  const filteredTotal = filtered.reduce((s, r) => s + r.amount, 0);
  const rank = useMemo(() => new Map(rows.map((r, i) => [r.key, i + 1])), [rows]);
  // Share bars are scaled to the single largest line in the whole register, so a
  // filtered view keeps its sense of proportion.
  const maxPct = useMemo(() => Math.max(...rows.map((r) => r.pct), 0.0001), [rows]);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2 pb-3 border-b border-line">
        <label className="relative flex-1 min-w-[180px] max-w-xs">
          <IconSearch className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setLimit(PAGE);
            }}
            placeholder="Search a company or fund"
            aria-label="Search"
            className="h-8 w-full rounded-lg border border-line-strong bg-surface pl-8 pr-2.5 text-[13px]"
          />
        </label>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Filter by type">
          {(["all", ...kinds] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => {
                setKind(k);
                setLimit(PAGE);
              }}
              aria-pressed={kind === k}
              className={`h-7 px-2.5 rounded-md text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent ${kind === k ? "bg-ink text-page" : "bg-surface-3 text-ink-2 hover:text-ink"}`}
            >
              {k === "all" ? "All" : EXPOSURE_KIND_LABELS[k]}
            </button>
          ))}
        </div>
        <span className="ml-auto font-mono text-[11px] text-muted tnum">
          {filtered.length} lines · {inr(filteredTotal)} · {pct(total > 0 ? (filteredTotal / total) * 100 : 0)}
        </span>
      </div>

      <table className="w-full text-[13px]">
        <thead className="sr-only sm:table-header-group sm:not-sr-only">
          <tr className="border-b border-line">
            <th className="label text-left py-2.5 pr-2 w-10">#</th>
            <th className="label text-left py-2.5 px-3">Holding</th>
            <th className="label text-right py-2.5 px-3">Your money</th>
            <th className="label text-right py-2.5 pl-3">Of portfolio</th>
          </tr>
        </thead>
        <tbody>
          {filtered.slice(0, limit).map((r) => {
            const isOpen = open === r.key;
            return (
              <Fragment key={r.key}>
                <tr className="border-b border-line hover:bg-surface-2 transition-colors cursor-pointer" onClick={() => setOpen(isOpen ? null : r.key)}>
                  <td className="py-3 pr-2 text-muted tnum">{rank.get(r.key)}</td>
                  <td className="py-3 px-3 min-w-0">
                    <button type="button" aria-expanded={isOpen} className="flex items-start gap-2 text-left rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                      <IconChevronRight size={14} className={`mt-0.5 shrink-0 text-muted transition-transform ${isOpen ? "rotate-90" : ""}`} />
                      <span className="min-w-0">
                        <span className="font-medium">{r.name}</span>
                        <span className="flex items-center gap-1.5 text-[11.5px] text-muted mt-0.5">
                          <span aria-hidden className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: KIND_COLOR[r.kind] }} />
                          {EXPOSURE_KIND_LABELS[r.kind]}
                          {r.sector && <> · {r.sector}</>}
                          {" · "}
                          {r.via.length === 1 ? `via ${r.via[0].name}` : `via ${r.via.length} holdings`}
                        </span>
                      </span>
                    </button>
                  </td>
                  <td className={`py-3 px-3 text-right tnum font-medium ${r.amount < 0 ? "text-bad" : ""}`}>{inr(r.amount)}</td>
                  <td className="py-3 pl-3 text-right tnum align-middle">
                    {pct(r.pct, 2)}
                    <span aria-hidden className="block mt-1.5 ml-auto h-1 w-20 sm:w-28 rounded-full bg-surface-3">
                      <span
                        className="block h-full rounded-full bg-accent grow-x"
                        style={{ width: `${Math.min(100, (Math.max(0, r.pct) / maxPct) * 100)}%` }}
                      />
                    </span>
                  </td>
                </tr>
                {isOpen && (
                  <tr className="border-b border-line bg-surface-2">
                    <td />
                    <td colSpan={3} className="py-3 pl-3">
                      <ul className="space-y-1 text-[12.5px]">
                        {r.via.map((v) => (
                          <li key={v.holdingId} className="flex flex-wrap justify-between gap-x-4">
                            <span>
                              {v.name}
                              <span className="text-muted"> · {v.pctOfHolding >= 99.99 ? "held directly" : `${pct(v.pctOfHolding, 2)} of this holding`}</span>
                            </span>
                            <span className="tnum">{inr(v.amount)}</span>
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {filtered.length === 0 && <p className="py-8 text-center text-[13px] text-muted">Nothing matches.</p>}
      {filtered.length > limit && (
        <div className="py-3 flex justify-center">
          <Button type="button" variant="ghost" onClick={() => setLimit(filtered.length)}>
            Show all {filtered.length} lines
          </Button>
        </div>
      )}
    </div>
  );
}
