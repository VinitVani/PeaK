/**
 * Groww sync: makes the dashboard's holdings and monthly history an exact copy of
 * what the engine reads from Groww's exports. Nothing is typed in by hand.
 *
 * - Mutual funds match holdings by AMFI scheme code, stocks by ticker (exchange
 *   suffix ignored), so a sync never duplicates.
 * - Every other holding is removed: bank accounts, bonds and anything entered by hand.
 * - Every month is written from Groww data. Figures a synced holding still has in
 *   months Groww doesn't cover are cleared, and months left empty are removed.
 * - Fully sold holdings are archived; bought-again ones are restored.
 *
 * Depends only on the schema, never on request context, so it can be exercised
 * outside Next.js against a copy of a database.
 */
import { and, eq, notInArray } from "drizzle-orm";
import type { Db } from "./db";
import { holdings, snapshotEntries, snapshots } from "./db/schema";
import type { GrowwFund, GrowwMonth, GrowwMonthly } from "./engine";
import type { AssetClass } from "./types";

/** Older syncs labelled months that held Groww funds only; kept so those labels are still understood. */
export const GROWW_ONLY_NOTE = "Groww funds only (created by Groww sync)";
export const CALCULATED_NOTE = "Calculated from your Groww reports";

const CLASS_MAP: Record<string, AssetClass> = {
  equity: "equity",
  debt: "debt",
  hybrid: "hybrid",
  gold: "gold",
  cash: "cash",
  international: "equity",
  other: "other",
};

export const appAssetClass = (engineClass: string): AssetClass => CLASS_MAP[engineClass] ?? "other";

type HoldingRow = typeof holdings.$inferSelect;

const baseSymbol = (s: string) => s.replace(/\.(NS|BO)$/i, "").toUpperCase();

/** The holding a Groww fund or stock corresponds to, if any. */
function matches(h: HoldingRow, f: GrowwFund): boolean {
  if (f.kind === "mf") return h.type === "mf" && h.priceSource === "mfapi" && !!f.amfi_code && h.symbol === f.amfi_code;
  if (h.type !== "stock" || h.priceSource !== "yahoo" || !h.symbol || !f.ticker) return false;
  // A holding recorded under an exchange symbol (SETFNIF50) is the same stock as a renamed Yahoo ticker (SBINIFTY50).
  const names = new Set([f.ticker, ...(f.aliases ?? [])].map(baseSymbol));
  return names.has(baseSymbol(h.symbol));
}

const fundKey = (f: GrowwFund) => (f.kind === "mf" ? `mf:${f.amfi_code}` : `stock:${f.ticker}`);

export type SyncPlan = {
  matched: { holdingId: number; name: string; fund: GrowwFund }[];
  toCreate: GrowwFund[];
  toRemove: { holdingId: number; name: string; type: string }[];
  months: string[];
  monthsCreated: string[];
  /** Existing months that will have nothing left once hand-entered holdings are removed. */
  monthsRemoved: string[];
  /** Existing figures for matched holdings that the sync will change or clear. */
  replacedEntries: number;
};

export function planSync(db: Db, data: GrowwMonthly): SyncPlan {
  const all = db.select().from(holdings).all();
  const matched: SyncPlan["matched"] = [];
  const toCreate: GrowwFund[] = [];
  const used = new Set<number>();
  for (const fund of data.funds) {
    const h = all.find((x) => !used.has(x.id) && matches(x, fund));
    if (h) {
      used.add(h.id);
      matched.push({ holdingId: h.id, name: h.name, fund });
    } else toCreate.push(fund);
  }
  const toRemove = all.filter((h) => !used.has(h.id)).map((h) => ({ holdingId: h.id, name: h.name, type: h.type }));

  const existing = new Map(db.select().from(snapshots).all().map((s) => [s.month, s.id]));
  const months = [...new Set(data.funds.flatMap((f) => f.months.map((m) => m.month)))].sort();
  const monthsCreated = months.filter((m) => !existing.has(m));
  const monthsRemoved = [...existing.keys()].filter((m) => !months.includes(m)).sort();

  let replacedEntries = 0;
  for (const { holdingId, fund } of matched) {
    const byMonth = new Map(fund.months.map((m) => [m.month, m]));
    for (const e of db.select().from(snapshotEntries).where(eq(snapshotEntries.holdingId, holdingId)).all()) {
      const month = [...existing.entries()].find(([, id]) => id === e.snapshotId)?.[0];
      const m = month ? byMonth.get(month) : undefined;
      if (!m || Math.abs(e.value - m.value) > 0.5 || Math.abs((e.units ?? -1) - m.units) > 0.0001) replacedEntries++;
    }
  }

  return { matched, toCreate, toRemove, months, monthsCreated, monthsRemoved, replacedEntries };
}

export type SyncResult = { created: number; removed: number; monthsWritten: number; entriesWritten: number };

/** Applies a sync in one transaction. */
export function applySync(db: Db, data: GrowwMonthly): SyncResult {
  const plan = planSync(db, data);
  const now = new Date().toISOString();
  let entriesWritten = 0;

  db.transaction((tx) => {
    // 1. Remove everything that doesn't come from Groww (entries, prices and daily history cascade).
    for (const r of plan.toRemove) tx.delete(holdings).where(eq(holdings.id, r.holdingId)).run();

    // 2. Holdings: matched ones follow Groww's held/sold state; the rest are created.
    const idByKey = new Map<string, number>();
    for (const m of plan.matched) {
      tx.update(holdings).set({ isActive: m.fund.held }).where(eq(holdings.id, m.holdingId)).run();
      idByKey.set(fundKey(m.fund), m.holdingId);
    }
    for (const fund of plan.toCreate) {
      const row: HoldingRow = tx
        .insert(holdings)
        .values({
          name: fund.name,
          type: fund.kind === "mf" ? "mf" : "stock",
          assetClass: appAssetClass(fund.asset_class),
          institution: "Groww",
          notes: "From your Groww reports",
          isActive: fund.held,
          createdAt: now,
          symbol: fund.kind === "mf" ? fund.amfi_code! : fund.ticker!,
          priceSource: fund.kind === "mf" ? "mfapi" : "yahoo",
        })
        .returning()
        .get();
      idByKey.set(fundKey(fund), row.id);
    }

    // 3. Months: every month Groww covers, labelled as calculated.
    const monthIds = new Map(tx.select().from(snapshots).all().map((s) => [s.month, s.id]));
    for (const month of plan.months) {
      const id = monthIds.get(month);
      if (id === undefined) {
        monthIds.set(month, tx.insert(snapshots).values({ month, note: CALCULATED_NOTE, createdAt: now }).returning().get().id);
      } else {
        tx.update(snapshots).set({ note: CALCULATED_NOTE }).where(eq(snapshots.id, id)).run();
      }
    }

    // 4. Entries: exactly Groww's figures. Anything else a synced holding has is cleared.
    const write = (snapshotId: number, holdingId: number, m: GrowwMonth) => {
      const values = { invested: m.invested, value: m.value, units: m.units, price: m.nav };
      tx.insert(snapshotEntries)
        .values({ snapshotId, holdingId, ...values })
        .onConflictDoUpdate({ target: [snapshotEntries.snapshotId, snapshotEntries.holdingId], set: values })
        .run();
      entriesWritten++;
    };
    for (const fund of data.funds) {
      const holdingId = idByKey.get(fundKey(fund))!;
      const keep = fund.months.map((m) => monthIds.get(m.month)!);
      for (const m of fund.months) write(monthIds.get(m.month)!, holdingId, m);
      tx.delete(snapshotEntries)
        .where(and(eq(snapshotEntries.holdingId, holdingId), keep.length ? notInArray(snapshotEntries.snapshotId, keep) : undefined))
        .run();
    }

    // 5. DATA-04: never keep a month with no entries.
    for (const [month, id] of monthIds) {
      const left = tx.select().from(snapshotEntries).where(eq(snapshotEntries.snapshotId, id)).all().length;
      if (left === 0) {
        tx.delete(snapshots).where(eq(snapshots.id, id)).run();
        monthIds.delete(month);
      }
    }
  });

  return { created: plan.toCreate.length, removed: plan.toRemove.length, monthsWritten: plan.months.length, entriesWritten };
}
