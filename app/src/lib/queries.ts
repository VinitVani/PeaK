import { cache } from "react";
import { asc, desc, eq } from "drizzle-orm";
import { activeDb, holdings, snapshots, snapshotEntries, type Db } from "./db";
import { engineReturns, returnKey } from "./engine";
import { GROWW_ONLY_NOTE } from "./groww-sync";
import { getActiveProfile } from "./profiles";
import { readSettings } from "./settings";
import { applyLivePrices, buildPortfolio, periodReturnPct, type EntryRow, type HoldingMeta, type LiveView, type Portfolio } from "./finance";
import { todayIst } from "./format";
import { readPriceCache } from "./prices";
import { type AssetClass, type HoldingType, type LivePrice, type Settings } from "./types";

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

export async function getSnapshotEntries(snapshotId: number) {
  const db = await activeDb();
  return db.select().from(snapshotEntries).where(eq(snapshotEntries.snapshotId, snapshotId)).all();
}

export async function getSettings(): Promise<Settings> {
  return readSettings(await activeDb());
}

/** The active profile's portfolio. Computed once per request however many callers ask. */
export const getPortfolio = cache(async (): Promise<Portfolio> => {
  const db = await activeDb();
  const p = portfolioFor(db);
  if ((await getActiveProfile()).isDemo) return p;
  return withEngineReturns(db, p);
});

/**
 * Replaces the month-end XIRR estimates with the engine's, which uses every transaction
 * date. Funds are matched by AMFI code and stocks by symbol. The portfolio total switches
 * only when every holding matched: a total must be built the same way as its rows. With the
 * engine off, everything keeps the month-end estimate and `returnsSource` says so.
 */
async function withEngineReturns(db: Db, p: Portfolio): Promise<Portfolio> {
  const returns = await engineReturns();
  if (!returns) return p;
  const today = Date.parse(`${todayIst()}T00:00:00Z`);
  const daysSince = (iso: string) => (today - Date.parse(`${iso}T00:00:00Z`)) / 86400000;
  const keyById = new Map(
    db
      .select()
      .from(holdings)
      .all()
      .map((h) => [h.id, !h.symbol ? null : h.type === "mf" && h.priceSource === "mfapi" ? returnKey.mf(h.symbol) : h.type === "stock" ? returnKey.stock(h.symbol) : null]),
  );
  // CALC-18: annualised once there is a year of history; before that, the plain return on cost.
  const periodReturn = (xirr: number, days: number, invested: number, gain: number) =>
    days >= 365 ? periodReturnPct(xirr, days) : invested > 0 ? (gain / invested) * 100 : null;

  let matched = 0;
  const hs = p.holdings.map((h) => {
    const key = keyById.get(h.id);
    const figure = key ? returns.byKey.get(key) : undefined;
    if (!figure) return h;
    matched++;
    if (figure.xirr === null || !figure.firstFlow) return h;
    const days = daysSince(figure.firstFlow);
    return { ...h, xirr: figure.xirr, annualized: days >= 365, returnPct: periodReturn(figure.xirr, days, h.invested, h.gain) };
  });
  const total = returns.portfolio;
  if (matched < p.holdings.length || total.xirr === null || !total.firstFlow) return { ...p, holdings: hs };
  const days = daysSince(total.firstFlow);
  return {
    ...p,
    holdings: hs,
    portfolioXirr: total.xirr,
    xirrAnnualized: days >= 365,
    portfolioReturnPct: periodReturn(total.xirr, days, p.totalInvested, p.totalGain),
    returnsSource: "transactions",
  };
}

export type LivePortfolio = {
  p: Portfolio;
  cache: Map<number, LivePrice>;
  live: LiveView;
  /** True when at least one holding is valued at a fetched price. */
  hasLive: boolean;
  /** Net worth now: live prices where there are any, else the latest month's values. */
  totalNow: number;
  /** Value per asset class on the same basis as `totalNow`. */
  byClassNow: { assetClass: AssetClass; value: number }[];
};

/**
 * The portfolio as it stands now. Every page values holdings through this one function,
 * so net worth and allocation are on the same basis wherever they appear.
 */
export const getLivePortfolio = cache(async (): Promise<LivePortfolio> => {
  const db = await activeDb();
  const p = await getPortfolio();
  const cache = await readPriceCache(db);
  const linkedIds = new Set(db.select().from(holdings).all().filter((h) => h.priceSource).map((h) => h.id));
  const live = applyLivePrices(p, cache, linkedIds);
  const hasLive = live.covered > 0;
  const byClass = new Map<AssetClass, number>();
  for (const h of p.holdings) byClass.set(h.assetClass, (byClass.get(h.assetClass) ?? 0) + (live.byHolding.get(h.id)?.value ?? h.value));
  return {
    p,
    cache,
    live,
    hasLive,
    totalNow: hasLive ? live.total : p.totalValue,
    byClassNow: Array.from(byClass, ([assetClass, value]) => ({ assetClass, value })).filter((c) => c.value > 0),
  };
});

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
