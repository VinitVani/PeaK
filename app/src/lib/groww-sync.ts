/**
 * Groww sync: writes the engine's month-end figures for each Groww fund into the
 * dashboard's holdings and monthly snapshots.
 *
 * Rules, each chosen to keep net worth history honest:
 * - Funds are matched to holdings by AMFI scheme code, so a sync never duplicates.
 * - Months the dashboard already has get Groww entries; nothing else in them changes.
 * - Months before the dashboard's first month are created holding Groww funds only,
 *   and say so in their note.
 * - Gaps between existing months are left alone: creating one would drop every
 *   other holding from it.
 * - The current month, if missing, is created with Groww funds at today's figures and
 *   every other active holding carried forward unchanged from the latest month (what
 *   the monthly update form would pre-fill).
 *
 * Depends only on the schema, never on request context, so it can be exercised
 * outside Next.js against a copy of a database.
 */
import { and, eq } from "drizzle-orm";
import type { Db } from "./db";
import { holdings, snapshotEntries, snapshots } from "./db/schema";
import type { GrowwFund, GrowwMonth, GrowwMonthly } from "./engine";
import type { AssetClass } from "./types";

export const GROWW_ONLY_NOTE = "Groww funds only (created by Groww sync)";
export const carriedNote = (from: string) => `Created by Groww sync: Groww funds at today's figures; other holdings carried forward from ${from}`;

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

export type LinkCandidate = { holdingId: number; name: string };

export type SyncPlan = {
  /** Existing holdings with the same AMFI code: updated in place. */
  matched: { holdingId: number; name: string; fund: GrowwFund }[];
  /** Funds with no holding yet: created (archived when fully redeemed). */
  toCreate: GrowwFund[];
  /** Active mutual fund holdings without a scheme code, which the user may link to a new fund. */
  linkCandidates: LinkCandidate[];
  monthsUpdated: string[];
  monthsGrowwOnly: string[];
  monthsSkipped: string[];
  current: { month: string; create: boolean; carryFrom: string | null; carried: number } | null;
  /** Existing entries for these funds whose figures the sync will replace. */
  replacedEntries: number;
};

type HoldingRow = typeof holdings.$inferSelect;

function existingMonths(db: Db): Map<string, number> {
  return new Map(db.select().from(snapshots).all().map((s) => [s.month, s.id]));
}

export function planSync(db: Db, data: GrowwMonthly, nowMonth: string): SyncPlan {
  const all = db.select().from(holdings).all();
  const byCode = new Map(all.filter((h) => h.type === "mf" && h.priceSource === "mfapi" && h.symbol).map((h) => [h.symbol!, h]));

  const matched: SyncPlan["matched"] = [];
  const toCreate: GrowwFund[] = [];
  for (const fund of data.funds) {
    const h = byCode.get(fund.amfi_code);
    if (h) matched.push({ holdingId: h.id, name: h.name, fund });
    else toCreate.push(fund);
  }

  const linkCandidates = all
    .filter((h) => h.type === "mf" && h.isActive && !(h.priceSource === "mfapi" && h.symbol))
    .map((h) => ({ holdingId: h.id, name: h.name }));

  const months = existingMonths(db);
  const first = months.size ? [...months.keys()].sort()[0] : null;
  const fundMonths = new Set(data.funds.flatMap((f) => f.months.map((m) => m.month)).filter((m) => m !== nowMonth));
  const monthsUpdated: string[] = [];
  const monthsGrowwOnly: string[] = [];
  const monthsSkipped: string[] = [];
  for (const m of [...fundMonths].sort()) {
    if (months.has(m)) monthsUpdated.push(m);
    else if (first === null || m < first) monthsGrowwOnly.push(m);
    else monthsSkipped.push(m);
  }

  let current: SyncPlan["current"] = null;
  if (data.funds.some((f) => f.months.some((m) => m.month === nowMonth))) {
    if (months.has(nowMonth)) {
      current = { month: nowMonth, create: false, carryFrom: null, carried: 0 };
    } else {
      const carryFrom = [...months.keys()].filter((m) => m < nowMonth).sort().at(-1) ?? null;
      const syncedIds = new Set(matched.map((m) => m.holdingId));
      const carried = carryFrom ? carriedEntries(db, months.get(carryFrom)!, syncedIds).length : 0;
      current = { month: nowMonth, create: true, carryFrom, carried };
    }
  }

  // Entries that already exist for matched holdings in months the sync writes.
  const written = new Set([...monthsUpdated, ...(current && !current.create ? [current.month] : [])]);
  let replacedEntries = 0;
  for (const { holdingId, fund } of matched) {
    for (const m of fund.months) {
      const snapId = months.get(m.month);
      if (!snapId || !written.has(m.month)) continue;
      const e = db.select().from(snapshotEntries).where(and(eq(snapshotEntries.snapshotId, snapId), eq(snapshotEntries.holdingId, holdingId))).get();
      if (e && (Math.abs(e.value - m.value) > 0.5 || Math.abs((e.units ?? -1) - m.units) > 0.0001)) replacedEntries++;
    }
  }

  return { matched, toCreate, linkCandidates, monthsUpdated, monthsGrowwOnly, monthsSkipped, current, replacedEntries };
}

/** Active holdings' entries in a month, excluding the given holdings. */
function carriedEntries(db: Db, snapshotId: number, exclude: Set<number>) {
  const active = new Set(db.select().from(holdings).all().filter((h) => h.isActive).map((h) => h.id));
  return db
    .select()
    .from(snapshotEntries)
    .where(eq(snapshotEntries.snapshotId, snapshotId))
    .all()
    .filter((e) => active.has(e.holdingId) && !exclude.has(e.holdingId));
}

export type SyncResult = { created: number; linked: number[]; monthsWritten: number; entriesWritten: number };

/**
 * Applies a sync in one transaction. `links` maps an AMFI code to an existing
 * holding id the user confirmed is the same fund; it is validated against the plan.
 */
export function applySync(db: Db, data: GrowwMonthly, nowMonth: string, links: Map<string, number>): SyncResult {
  const plan = planSync(db, data, nowMonth);
  const allowed = new Set(plan.linkCandidates.map((c) => c.holdingId));
  const creatable = new Set(plan.toCreate.map((f) => f.amfi_code));
  for (const [code, id] of links) {
    if (!creatable.has(code) || !allowed.has(id)) throw new Error("That link is no longer valid. Reload the page and try again.");
  }
  if (new Set(links.values()).size !== links.size) throw new Error("Each holding can be linked to only one fund.");

  const now = new Date().toISOString();
  let entriesWritten = 0;
  let monthsWritten = 0;

  db.transaction((tx) => {
    // 1. Holdings: matched ones stay; linked ones get the scheme code; the rest are created.
    const idByCode = new Map(plan.matched.map((m) => [m.fund.amfi_code, m.holdingId]));
    for (const fund of plan.toCreate) {
      const linkId = links.get(fund.amfi_code);
      if (linkId !== undefined) {
        tx.update(holdings).set({ symbol: fund.amfi_code, priceSource: "mfapi" }).where(eq(holdings.id, linkId)).run();
        idByCode.set(fund.amfi_code, linkId);
        continue;
      }
      const row: HoldingRow = tx
        .insert(holdings)
        .values({
          name: fund.name,
          type: "mf",
          assetClass: appAssetClass(fund.asset_class),
          institution: "Groww",
          notes: "Added by Groww sync",
          isActive: fund.held,
          createdAt: now,
          symbol: fund.amfi_code,
          priceSource: "mfapi",
        })
        .returning()
        .get();
      idByCode.set(fund.amfi_code, row.id);
    }

    const months = existingMonths(tx as unknown as Db);
    const snapshotFor = (month: string, note: string | null): number => {
      const id = months.get(month);
      if (id !== undefined) return id;
      const s = tx.insert(snapshots).values({ month, note, createdAt: now }).returning().get();
      months.set(month, s.id);
      monthsWritten++;
      return s.id;
    };
    const write = (snapshotId: number, holdingId: number, m: GrowwMonth) => {
      const values = { invested: m.invested, value: m.value, units: m.units, price: m.nav };
      tx.insert(snapshotEntries)
        .values({ snapshotId, holdingId, ...values })
        .onConflictDoUpdate({ target: [snapshotEntries.snapshotId, snapshotEntries.holdingId], set: values })
        .run();
      entriesWritten++;
    };

    // 2. Past months: existing ones are updated, earlier ones created Groww-only, gaps skipped.
    const updated = new Set(plan.monthsUpdated);
    const growwOnly = new Set(plan.monthsGrowwOnly);
    for (const fund of data.funds) {
      const holdingId = idByCode.get(fund.amfi_code)!;
      for (const m of fund.months) {
        if (updated.has(m.month)) write(months.get(m.month)!, holdingId, m);
        else if (growwOnly.has(m.month)) write(snapshotFor(m.month, GROWW_ONLY_NOTE), holdingId, m);
      }
    }
    monthsWritten += plan.monthsUpdated.length;

    // 3. The current month: Groww at today's figures; if new, everything else carried forward.
    if (plan.current) {
      const synced = new Set(idByCode.values());
      const carryFromId = plan.current.carryFrom ? months.get(plan.current.carryFrom) ?? null : null;
      const carry = plan.current.create && carryFromId !== null ? carriedEntries(tx as unknown as Db, carryFromId, synced) : [];
      const snapId = snapshotFor(plan.current.month, plan.current.create && plan.current.carryFrom ? carriedNote(plan.current.carryFrom) : plan.current.create ? GROWW_ONLY_NOTE : null);
      if (!plan.current.create) monthsWritten++;
      for (const e of carry) {
        tx.insert(snapshotEntries)
          .values({ snapshotId: snapId, holdingId: e.holdingId, invested: e.invested, value: e.value, units: e.units, price: e.price })
          .onConflictDoNothing()
          .run();
      }
      for (const fund of data.funds) {
        const m = fund.months.find((x) => x.month === plan.current!.month);
        if (m) write(snapId, idByCode.get(fund.amfi_code)!, m);
      }
    }
  });

  return { created: plan.toCreate.length - links.size, linked: [...links.values()], monthsWritten, entriesWritten };
}
