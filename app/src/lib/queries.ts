import { asc, desc, eq } from "drizzle-orm";
import { activeDb, holdings, snapshots, snapshotEntries, type Db } from "./db";
import { engineXirrByCode } from "./engine";
import { GROWW_ONLY_NOTE } from "./groww-sync";
import { getActiveProfile } from "./profiles";
import { readSettings } from "./settings";
import { buildPortfolio, type EntryRow, type HoldingMeta, type Portfolio } from "./finance";
import { type AssetClass, type HoldingType, type Settings } from "./types";

// Every read resolves the active profile's database from the request cookie.

export async function listHoldings(includeInactive = false) {
  const db = await activeDb();
  const rows = db.select().from(holdings).orderBy(asc(holdings.name)).all();
  return includeInactive ? rows : rows.filter((h) => h.isActive);
}

export async function getHolding(id: number) {
  const db = await activeDb();
  return db.select().from(holdings).where(eq(holdings.id, id)).get() ?? null;
}

export async function listSnapshots() {
  const db = await activeDb();
  return db.select().from(snapshots).orderBy(desc(snapshots.month)).all();
}

export async function getSnapshotByMonth(month: string) {
  const db = await activeDb();
  return db.select().from(snapshots).where(eq(snapshots.month, month)).get() ?? null;
}

export async function getSnapshotEntries(snapshotId: number) {
  const db = await activeDb();
  return db.select().from(snapshotEntries).where(eq(snapshotEntries.snapshotId, snapshotId)).all();
}

/** Entries of the most recent snapshot strictly before `month` (used to prefill a new month). */
export async function getPreviousSnapshotEntries(month: string) {
  const db = await activeDb();
  const prev = db
    .select()
    .from(snapshots)
    .orderBy(desc(snapshots.month))
    .all()
    .find((s) => s.month < month);
  if (!prev) return { snapshot: null, entries: [] as Awaited<ReturnType<typeof getSnapshotEntries>> };
  return { snapshot: prev, entries: await getSnapshotEntries(prev.id) };
}

export async function getSettings(): Promise<Settings> {
  return readSettings(await activeDb());
}

export async function getPortfolio(): Promise<Portfolio> {
  const db = await activeDb();
  const p = portfolioFor(db);
  if ((await getActiveProfile()).isDemo) return p;
  return withEngineXirr(db, p);
}

/**
 * Funds synced from Groww use the engine's XIRR, computed from every transaction date,
 * so this figure matches the Funds page. Month-end snapshots can only approximate it.
 * Everything else, and every fund when the engine is unavailable, keeps the snapshot XIRR.
 */
async function withEngineXirr(db: Db, p: Portfolio): Promise<Portfolio> {
  const byCode = await engineXirrByCode();
  if (byCode.size === 0) return p;
  const codeById = new Map(
    db
      .select()
      .from(holdings)
      .all()
      .filter((h) => h.type === "mf" && h.priceSource === "mfapi" && h.symbol)
      .map((h) => [h.id, h.symbol!]),
  );
  return {
    ...p,
    holdings: p.holdings.map((h) => {
      const code = codeById.get(h.id);
      return code && byCode.has(code) ? { ...h, xirr: byCode.get(code)! } : h;
    }),
  };
}

/** The portfolio for a specific database handle — for code that runs outside a request. */
export function portfolioFor(db: Db): Portfolio {
  const hs: HoldingMeta[] = db
    .select()
    .from(holdings)
    .all()
    .map((h) => ({
      id: h.id,
      name: h.name,
      type: h.type as HoldingType,
      assetClass: h.assetClass as AssetClass,
      institution: h.institution,
      isActive: h.isActive,
    }));

  const entries: EntryRow[] = db
    .select({
      month: snapshots.month,
      holdingId: snapshotEntries.holdingId,
      invested: snapshotEntries.invested,
      value: snapshotEntries.value,
      units: snapshotEntries.units,
      price: snapshotEntries.price,
    })
    .from(snapshotEntries)
    .innerJoin(snapshots, eq(snapshotEntries.snapshotId, snapshots.id))
    .all();

  // Charts start at the first month that isn't a Groww-only month.
  const seriesFrom =
    db
      .select({ month: snapshots.month, note: snapshots.note })
      .from(snapshots)
      .all()
      .filter((s) => s.note !== GROWW_ONLY_NOTE)
      .map((s) => s.month)
      .sort()[0] ?? null;

  return buildPortfolio(hs, entries, { seriesFrom });
}

/** One holding's monthly rows across all snapshots, oldest first (dossier pages). */
export async function getHoldingEntries(holdingId: number): Promise<EntryRow[]> {
  const db = await activeDb();
  return db
    .select({
      month: snapshots.month,
      holdingId: snapshotEntries.holdingId,
      invested: snapshotEntries.invested,
      value: snapshotEntries.value,
      units: snapshotEntries.units,
      price: snapshotEntries.price,
    })
    .from(snapshotEntries)
    .innerJoin(snapshots, eq(snapshotEntries.snapshotId, snapshots.id))
    .where(eq(snapshotEntries.holdingId, holdingId))
    .orderBy(asc(snapshots.month))
    .all();
}
