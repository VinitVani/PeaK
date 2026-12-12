import { asc, desc, eq } from "drizzle-orm";
import { activeDb, holdings, snapshots, snapshotEntries, type Db } from "./db";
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
  return portfolioFor(await activeDb());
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

  return buildPortfolio(hs, entries);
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
