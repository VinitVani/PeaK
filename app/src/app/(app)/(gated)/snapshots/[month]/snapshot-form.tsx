"use client";

import { useRouter } from "next/navigation";
import { useActionState, useMemo, useState } from "react";
import { IconAlert, IconRefresh } from "@/components/icons";
import { Button, Card, ClassDot, Delta, Figure, FigureRow, LinkButton, Td, Th } from "@/components/ui";
import { saveSnapshot, type SnapshotState } from "@/lib/actions";
import { currentMonth, inr, inrDelta, monthLabel, pctDelta, timeLabel } from "@/lib/format";
import { CASH_LIKE_TYPES, HOLDING_TYPE_LABELS, UNIT_PRICED_TYPES, type AssetClass, type HoldingType } from "@/lib/types";

export type SnapshotRow = {
  id: number;
  name: string;
  type: HoldingType;
  assetClass: AssetClass;
  institution: string | null;
  invested: number | null;
  value: number | null;
  units: number | null;
  price: number | null;
  prevValue: number | null;
  prevInvested: number | null;
  prefilled: boolean;
  linked: boolean; // has a live price source
};

type PriceResponse = { prices: { holdingId: number; price: number | null; priceDate: string | null; error: string | null }[]; fetchedAt: string | null };

type Draft = { invested: string; value: string; units: string; price: string };

const toStr = (n: number | null) => (n === null ? "" : String(n));
const clean = (s: string) => s.replace(/[,₹\s]/g, "");
/** Mirrors the server: blank is fine, anything else must be a non-negative number (DATA-02). */
const isInvalid = (s: string) => clean(s) !== "" && !/^\d+(\.\d+)?$/.test(clean(s));
const toNum = (s: string) => (clean(s) === "" || isInvalid(s) ? null : Number(clean(s)));
/** CALC-08: any linked holding gets units + price fields, not just MF / stock / gold. */
const hasPriceInputs = (r: SnapshotRow) => UNIT_PRICED_TYPES.has(r.type) || r.linked;

const initialState: SnapshotState = { error: null, invalid: [] };

export function SnapshotForm({ profileId, month, rows, note }: { profileId: string; month: string; rows: SnapshotRow[]; note: string }) {
  const router = useRouter();
  const [state, action, pending] = useActionState(saveSnapshot, initialState);
  const [noteText, setNoteText] = useState(note);
  const [drafts, setDrafts] = useState<Record<number, Draft>>(() =>
    Object.fromEntries(rows.map((r) => [r.id, { invested: toStr(r.invested), value: toStr(r.value), units: toStr(r.units), price: toStr(r.price) }])),
  );

  const set = (id: number, patch: Partial<Draft>) =>
    setDrafts((d) => {
      const next = { ...d[id], ...patch };
      const u = toNum(next.units);
      const p = toNum(next.price);
      // units × price drives value for unit-priced holdings.
      if (("units" in patch || "price" in patch) && u !== null && p !== null) next.value = String(Math.round(u * p * 100) / 100);
      // CALC-24: a value typed by hand wins over a price prefilled from last month — drop
      // the stale price it contradicts, so the month isn't scored against an old NAV.
      else if ("value" in patch) {
        const v = toNum(next.value);
        if (v !== null && u !== null && p !== null && Math.abs(u * p - v) > Math.max(1, v * 0.005)) next.price = "";
      }
      return { ...d, [id]: next };
    });

  const totals = useMemo(() => {
    let value = 0;
    let invested = 0;
    let prevValue = 0;
    let counted = 0;
    for (const r of rows) {
      const d = drafts[r.id];
      const v = toNum(d.value);
      if (v === null) continue;
      counted++;
      value += v;
      invested += CASH_LIKE_TYPES.has(r.type) ? v : (toNum(d.invested) ?? v);
      prevValue += r.prevValue ?? 0;
    }
    return { value, invested, prevValue, counted };
  }, [drafts, rows]);

  const invalidIds = new Set([...rows.filter((r) => Object.values(drafts[r.id]).some(isInvalid)).map((r) => r.id), ...state.invalid]);
  const clientInvalid = rows.filter((r) => Object.values(drafts[r.id]).some(isInvalid));

  const hasPrev = rows.some((r) => r.prevValue !== null);
  const change = hasPrev ? totals.value - totals.prevValue : null;
  const changePct = change !== null && totals.prevValue > 0 ? (change / totals.prevValue) * 100 : null;

  const priceRows = rows.filter((r) => r.linked && hasPriceInputs(r));
  // DATA-06: live prices are today's. Offering them for an earlier month would overwrite
  // that month's closing values with today's, silently rewriting history.
  const isCurrentMonth = month === currentMonth();
  const [fetching, setFetching] = useState(false);
  const [fetchMsg, setFetchMsg] = useState<string | null>(null);

  const fetchPrices = async () => {
    setFetching(true);
    setFetchMsg(null);
    try {
      const r = await fetch(`/api/prices?profile=${encodeURIComponent(profileId)}`, { method: "POST" });
      if (r.status === 401) {
        router.refresh(); // UI-02: session ended or profile locked — let the layout take over
        return;
      }
      if (r.status === 409) {
        setFetchMsg("The active profile changed in another tab — prices weren't filled. Switch back and try again.");
        return;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = (await r.json()) as PriceResponse;
      const byId = new Map(priceRows.map((x) => [x.id, x]));
      let filled = 0;
      const failed: string[] = [];
      for (const pr of j.prices) {
        const row = byId.get(pr.holdingId);
        if (!row) continue;
        if (pr.price === null || pr.error) {
          failed.push(row.name);
          if (pr.price === null) continue;
        }
        set(pr.holdingId, { price: String(pr.price) });
        filled++;
      }
      setFetchMsg(
        `Filled ${filled} price${filled === 1 ? "" : "s"}${j.fetchedAt ? ` as of ${timeLabel(j.fetchedAt)}` : ""}${failed.length ? ` · couldn't refresh: ${failed.join(", ")}` : ""}. Check units, then save.`,
      );
    } catch (e) {
      setFetchMsg(`Could not fetch prices: ${e instanceof Error ? e.message : "unknown error"}`);
    } finally {
      setFetching(false);
    }
  };

  const inputCls = (id: number, field: keyof Draft, extra = "") => `w-full text-right ${extra} ${invalidIds.has(id) && isInvalid(drafts[id][field]) ? "!border-bad !bg-bad-bg" : ""}`;

  return (
    <form
      action={action}
      onSubmit={(e) => {
        // DATA-12: saving with every value cleared deletes the month. Ask first — deleting it
        // from the month list asks, so doing it by accident here shouldn't be silent.
        if (totals.counted === 0 && !window.confirm(`Every value is blank, so saving will delete ${monthLabel(month)} and its daily history. Continue?`)) {
          e.preventDefault();
        }
      }}
    >
      <input type="hidden" name="profileId" value={profileId} />
      <input type="hidden" name="month" value={month} />

      <FigureRow className="mb-8">
        <Figure label="Net worth this month" value={inr(totals.value)} />
        <Figure label="Total invested" value={inr(totals.invested)} />
        <Figure
          label="Change vs last month"
          value={change === null ? "—" : inrDelta(change)}
          delta={change !== null ? { value: change, text: changePct === null ? "—" : pctDelta(changePct) } : undefined}
        />
        <Figure label="Holdings entered" value={`${totals.counted} / ${rows.length}`} />
      </FigureRow>

      {(state.error || clientInvalid.length > 0) && (
        <p role="alert" className="mb-6 flex items-start gap-2 text-[13px] font-medium text-bad">
          <IconAlert className="mt-0.5 shrink-0" />
          {clientInvalid.length > 0
            ? `Fix the highlighted ${clientInvalid.length === 1 ? "entry" : "entries"} (${clientInvalid.map((r) => r.name).join(", ")}) — only numbers are allowed.`
            : state.error}
        </p>
      )}

      <Card
        title="Values"
        subtitle="Invested is the cumulative amount put in (cost basis), not this month's SIP. Clear a value to skip that holding this month."
        padded={false}
        action={
          priceRows.length > 0 && isCurrentMonth ? (
            <Button type="button" variant="secondary" onClick={fetchPrices} disabled={fetching}>
              <IconRefresh className={fetching ? "animate-spin" : ""} />
              {fetching ? "Fetching…" : `Fetch latest prices (${priceRows.length})`}
            </Button>
          ) : undefined
        }
      >
        {fetchMsg && <p className="px-5 sm:px-6 py-2.5 text-[12.5px] text-ink-2 bg-accent-bg/50 border-b border-line">{fetchMsg}</p>}
        <div className="relative overflow-x-auto">
          <table className="w-full text-[13px] min-w-[880px]">
            <thead>
              <tr className="border-b border-line">
                <Th>Holding</Th>
                <Th align="right" className="w-32">
                  Units
                </Th>
                <Th align="right" className="w-36">
                  NAV / price
                </Th>
                <Th align="right" className="w-44">
                  Invested (total)
                </Th>
                <Th align="right" className="w-44">
                  Current value
                </Th>
                <Th align="right" className="w-36">
                  vs last month
                </Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const d = drafts[r.id];
                const isCash = CASH_LIKE_TYPES.has(r.type);
                const priced = hasPriceInputs(r);
                const v = toNum(d.value);
                const delta = v !== null && r.prevValue !== null ? v - r.prevValue : null;
                return (
                  <tr key={r.id} className="border-b border-line last:border-0">
                    <Td className="py-2">
                      <div className="font-medium flex items-center gap-2">
                        <ClassDot assetClass={r.assetClass} />
                        {r.name}
                      </div>
                      <div className="text-[12px] text-muted pl-4 mt-0.5">
                        {HOLDING_TYPE_LABELS[r.type]}
                        {r.institution ? ` · ${r.institution}` : ""}
                      </div>
                    </Td>
                    <Td className="py-2">
                      {priced ? <input name={`units_${r.id}`} aria-label={`${r.name} units`} aria-invalid={isInvalid(d.units)} inputMode="decimal" value={d.units} onChange={(e) => set(r.id, { units: e.target.value })} className={inputCls(r.id, "units")} placeholder="—" /> : null}
                    </Td>
                    <Td className="py-2">
                      {priced ? <input name={`price_${r.id}`} aria-label={`${r.name} price`} aria-invalid={isInvalid(d.price)} inputMode="decimal" value={d.price} onChange={(e) => set(r.id, { price: e.target.value })} className={inputCls(r.id, "price")} placeholder="—" /> : null}
                    </Td>
                    <Td className="py-2">
                      {isCash ? (
                        <span className="block text-right text-muted text-[12px] pr-2">= value</span>
                      ) : (
                        <input name={`invested_${r.id}`} aria-label={`${r.name} invested`} aria-invalid={isInvalid(d.invested)} inputMode="decimal" value={d.invested} onChange={(e) => set(r.id, { invested: e.target.value })} className={inputCls(r.id, "invested")} placeholder="0" />
                      )}
                    </Td>
                    <Td className="py-2">
                      <input name={`value_${r.id}`} aria-label={`${r.name} current value`} aria-invalid={isInvalid(d.value)} inputMode="decimal" value={d.value} onChange={(e) => set(r.id, { value: e.target.value })} className={inputCls(r.id, "value", "font-medium")} placeholder="blank = skip" />
                    </Td>
                    <Td align="right" className="py-2 tnum text-[12.5px]">
                      {r.prevValue === null ? <span className="text-muted">new</span> : <Delta value={delta} text={delta === null ? "—" : inrDelta(delta)} />}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="card mt-5 p-4 flex flex-wrap items-center gap-3 sticky bottom-4" style={{ boxShadow: "var(--shadow-md)" }}>
        <input name="note" aria-label="Note for this month" maxLength={300} value={noteText} onChange={(e) => setNoteText(e.target.value)} placeholder="Note for this month (optional) — e.g. bonus invested, market dip" className="flex-1 min-w-[240px]" />
        <Button type="submit" disabled={pending || clientInvalid.length > 0}>
          {pending ? "Saving…" : "Save month"}
        </Button>
        <LinkButton href="/snapshots" variant="secondary">
          Cancel
        </LinkButton>
      </div>
    </form>
  );
}
