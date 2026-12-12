import { asc, desc, eq, sql } from "drizzle-orm";
import { checkins, dailyValues, holdings, snapshots, snapshotEntries, type Db } from "./db";
import { addDaysIso, todayIst } from "./format";
import { readMarketHistory, writeMarketHistory } from "./market";
import { FX_SYMBOL, GOLD_SYMBOL, TROY_OUNCE_GRAMS, fetchMfHistory, fetchYahooHistoryBatch, readPriceCache, type PricePoint } from "./prices";
import { BENCHMARK_SYMBOL, MARKET_SYMBOLS, type HoldingType, type PriceSource } from "./types";

export const HISTORY_DAYS = 90;

type LatestEntry = {
  holdingId: number;
  name: string;
  type: HoldingType;
  units: number | null;
  value: number;
  invested: number;
  symbol: string | null;
  priceSource: PriceSource | null;
};

/**
 * Every active holding's row in the most recent monthly update that has entries
 * (DATA-04: an empty month never becomes the basis for the daily ledger).
 */
function latestEntries(db: Db): { month: string | null; rows: LatestEntry[] } {
  const snap = db
    .select({ id: snapshots.id, month: snapshots.month })
    .from(snapshots)
    .where(sql`exists (select 1 from ${snapshotEntries} where ${snapshotEntries.snapshotId} = ${snapshots.id})`)
    .orderBy(desc(snapshots.month))
    .get();
  if (!snap) return { month: null, rows: [] };
  const rows = db
    .select({
      holdingId: snapshotEntries.holdingId,
      name: holdings.name,
      type: holdings.type,
      units: snapshotEntries.units,
      value: snapshotEntries.value,
      invested: snapshotEntries.invested,
      symbol: holdings.symbol,
      priceSource: holdings.priceSource,
      isActive: holdings.isActive,
    })
    .from(snapshotEntries)
    .innerJoin(holdings, eq(snapshotEntries.holdingId, holdings.id))
    .where(eq(snapshotEntries.snapshotId, snap.id))
    .all()
    .filter((r) => r.isActive)
    .map((r) => ({ ...r, type: r.type as HoldingType, priceSource: r.priceSource as PriceSource | null }));
  return { month: snap.month, rows };
}

// ---------- Capture ----------

/**
 * Writes today's valuation for every holding: units × cached price where we have both,
 * otherwise the latest monthly value. Each row also stores the cost basis, so later
 * changes can be split into new money and market movement.
 */
export async function captureToday(db: Db): Promise<{ date: string; total: number; live: number }> {
  const date = todayIst();
  const { rows } = latestEntries(db);
  const cache = await readPriceCache(db);
  let total = 0;
  let live = 0;
  db.transaction((tx) => {
    for (const r of rows) {
      const lp = cache.get(r.holdingId);
      const price = lp && lp.price !== null && r.units !== null ? lp.price : null;
      const value = price !== null ? r.units! * price : r.value;
      // DAILY-04: a failed refresh reusing the last good price is 'stale', not 'live'.
      const source = price === null ? "snapshot" : lp!.error ? "stale" : "live";
      total += value;
      if (source === "live") live++;
      tx.insert(dailyValues)
        .values({ date, holdingId: r.holdingId, price, value, source, invested: r.invested })
        .onConflictDoUpdate({ target: [dailyValues.date, dailyValues.holdingId], set: { price, value, source, invested: r.invested } })
        .run();

      // CALC-09: a price published for an earlier day (e.g. a NAV dated yesterday) belongs to
      // that day — correct that row, preserving its units. DAILY-06: only that one day. A
      // cached quote that is several days old says nothing about the days after it, and
      // rewriting them destroys prices already recorded for those days.
      if (price !== null && lp!.priceDate && lp!.priceDate < date) {
        tx.run(sql`
          update ${dailyValues}
          set value = case when price > 0 then value * ${price} / price else value end, price = ${price}
          where holding_id = ${r.holdingId} and date = ${lp!.priceDate}
            and price is not null and price != ${price}
        `);
      }
    }
  });
  return { date, total, live };
}

/** True when the ledger has any value for today. */
export function hasRowsToday(db: Db): boolean {
  const row = db.select({ n: sql<number>`count(*)` }).from(dailyValues).where(eq(dailyValues.date, todayIst())).get();
  return (row?.n ?? 0) > 0;
}

export function dailyRowCount(db: Db): number {
  return db.select({ n: sql<number>`count(*)` }).from(dailyValues).get()?.n ?? 0;
}

// ---------- Backfill ----------

/**
 * Carries each quote forward to the days that follow it. `fillBefore` decides what happens
 * to dates *before* the first quote: for a holding's own price that approximation is
 * harmless, but for a benchmark being rebased it would turn a three-day move into a
 * three-month one (DAILY-07), so those dates are left out instead.
 */
function forwardFill(points: PricePoint[], dates: string[], { fillBefore = true }: { fillBefore?: boolean } = {}): Map<string, number> {
  const out = new Map<string, number>();
  if (points.length === 0) return out;
  let i = 0;
  let last: number | null = fillBefore ? points[0].price : null;
  for (const d of dates) {
    while (i < points.length && points[i].date <= d) {
      last = points[i].price;
      i++;
    }
    if (last !== null) out.set(d, last);
  }
  return out;
}

/**
 * Reconstructs the last HISTORY_DAYS of daily values from price history, assuming
 * the units in the latest monthly update were held throughout. Never overwrites a
 * 'live' or 'stale' row. Also stores benchmark / market index history (in rupees).
 */
export async function backfillHistory(db: Db, days = HISTORY_DAYS): Promise<{ dates: number; holdings: number; errors: string[] }> {
  const { rows } = latestEntries(db);
  const errors: string[] = [];

  const yahooSymbols = new Set<string>(MARKET_SYMBOLS.map((m) => m.symbol));
  yahooSymbols.add(FX_SYMBOL);
  for (const r of rows) {
    if (r.priceSource === "yahoo" && r.symbol && r.units !== null) yahooSymbols.add(r.symbol);
    if (r.priceSource === "gold_spot" && r.units !== null) yahooSymbols.add(GOLD_SYMBOL);
  }

  const range = days <= 90 ? "3mo" : days <= 180 ? "6mo" : "1y";
  let yahoo = new Map<string, PricePoint[]>();
  try {
    yahoo = await fetchYahooHistoryBatch(Array.from(yahooSymbols), range);
  } catch (e) {
    errors.push(`Yahoo history: ${e instanceof Error ? e.message : String(e)}`);
  }

  const mf = new Map<number, PricePoint[]>();
  await Promise.all(
    rows
      .filter((r) => r.priceSource === "mfapi" && r.symbol && r.units !== null)
      .map(async (r) => {
        try {
          mf.set(r.holdingId, await fetchMfHistory(r.symbol!, days));
        } catch (e) {
          errors.push(`${r.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }),
  );

  // Trading-day calendar = union of every date we have a quote for, within the window.
  // Today is excluded: its bar is unfinished and belongs to the live capture.
  const today = todayIst();
  const cutoff = addDaysIso(today, -days);
  const dateSet = new Set<string>();
  for (const pts of yahoo.values()) for (const p of pts) if (p.date >= cutoff && p.date < today) dateSet.add(p.date);
  for (const pts of mf.values()) for (const p of pts) if (p.date >= cutoff && p.date < today) dateSet.add(p.date);
  const dates = Array.from(dateSet).sort();
  if (dates.length === 0) return { dates: 0, holdings: 0, errors: errors.length ? errors : ["No price history returned"] };

  // Gold ₹/g series from USD/oz × USD/INR.
  const goldUsd = forwardFill(yahoo.get(GOLD_SYMBOL) ?? [], dates);
  const fx = forwardFill(yahoo.get(FX_SYMBOL) ?? [], dates);
  const goldInr = new Map<string, number>();
  if (goldUsd.size && fx.size) for (const d of dates) goldInr.set(d, Math.round((goldUsd.get(d)! * fx.get(d)!) / TROY_OUNCE_GRAMS));

  const perHolding = new Map<number, Map<string, number>>(); // holdingId -> date -> price
  for (const r of rows) {
    if (r.units === null || !r.priceSource) continue;
    if (r.priceSource === "mfapi") {
      const pts = mf.get(r.holdingId);
      if (pts?.length) perHolding.set(r.holdingId, forwardFill(pts, dates));
    } else if (r.priceSource === "yahoo" && r.symbol) {
      const pts = yahoo.get(r.symbol);
      if (pts?.length) perHolding.set(r.holdingId, forwardFill(pts, dates));
    } else if (r.priceSource === "gold_spot" && goldInr.size) {
      perHolding.set(r.holdingId, goldInr);
    }
  }

  db.transaction((tx) => {
    for (const d of dates) {
      for (const r of rows) {
        const price = perHolding.get(r.holdingId)?.get(d) ?? null;
        const value = price !== null && r.units !== null ? r.units * price : r.value;
        tx.insert(dailyValues)
          .values({ date: d, holdingId: r.holdingId, price, value, source: "backfill", invested: r.invested })
          .onConflictDoUpdate({
            target: [dailyValues.date, dailyValues.holdingId],
            set: { price, value, source: "backfill", invested: r.invested },
            // DAILY-05: only ever replace a previous reconstruction. Rows captured live
            // ('live'/'stale') or carried from a monthly update ('snapshot') are real
            // observations of that day and must survive a rebuild.
            setWhere: sql`${dailyValues.source} = 'backfill'`,
          })
          .run();
      }
    }
  });

  for (const m of MARKET_SYMBOLS) {
    if (m.kind === "gold") {
      // CALC-10: history uses the same unit as the tile — rupees per gram.
      writeMarketHistory(db, m.symbol, Array.from(goldInr, ([date, price]) => ({ date, price })));
      continue;
    }
    const pts = yahoo.get(m.symbol);
    if (pts?.length) writeMarketHistory(db, m.symbol, pts.filter((p) => p.date >= cutoff && p.date < today));
  }

  return { dates: dates.length, holdings: perHolding.size, errors };
}

// ---------- Ledger reads ----------

type LedgerRow = { holdingId: number; name: string; assetClass: string; value: number; invested: number | null; price: number | null; source: string };

function loadLedger(db: Db, fromDate: string): { dates: string[]; byDate: Map<string, Map<number, LedgerRow>> } {
  const rows = db
    .select({
      date: dailyValues.date,
      holdingId: dailyValues.holdingId,
      name: holdings.name,
      assetClass: holdings.assetClass,
      value: dailyValues.value,
      invested: dailyValues.invested,
      price: dailyValues.price,
      source: dailyValues.source,
    })
    .from(dailyValues)
    .innerJoin(holdings, eq(dailyValues.holdingId, holdings.id))
    .where(sql`${dailyValues.date} >= ${fromDate}`)
    .orderBy(asc(dailyValues.date))
    .all();
  const byDate = new Map<string, Map<number, LedgerRow>>();
  for (const { date, ...r } of rows) {
    if (!byDate.has(date)) byDate.set(date, new Map());
    byDate.get(date)!.set(r.holdingId, r);
  }
  return { dates: Array.from(byDate.keys()), byDate };
}

/**
 * Splits one holding's change between two valuations into new money (flow) and market
 * movement. DAILY-02 / CALC-01 / CALC-02: added holdings, removed holdings and changes in
 * cost basis (SIPs, monthly updates, bank balances) are flows, never gains or losses.
 */
function splitChange(a: LedgerRow | undefined, b: LedgerRow | undefined): { flow: number; market: number } {
  if (a && b) {
    // Priced holdings: only the price move is market movement. Units bought, sold or
    // corrected are new money, even when the cost basis wasn't updated to match.
    if (a.price !== null && b.price !== null && a.price > 0 && b.price > 0) {
      const units = a.value / a.price;
      const market = units * (b.price - a.price);
      return { flow: b.value - a.value - market, market };
    }
    const flow = a.invested !== null && b.invested !== null ? b.invested - a.invested : 0;
    return { flow, market: b.value - a.value - flow };
  }
  if (b) return { flow: b.value, market: 0 }; // started tracking
  if (a) return { flow: -a.value, market: 0 }; // stopped tracking / sold
  return { flow: 0, market: 0 };
}

export type DailyPoint = {
  date: string;
  total: number; // net worth that day
  flow: number; // new money since the previous point
  market: number; // market movement since the previous point
  index: number; // performance index (100 at the first point), unaffected by flows
};

/** Portfolio per day, oldest first, with flows separated from market movement. */
export function readDailySeries(db: Db, days = HISTORY_DAYS): DailyPoint[] {
  const { dates, byDate } = loadLedger(db, addDaysIso(todayIst(), -days));
  const out: DailyPoint[] = [];
  let prev: Map<number, LedgerRow> | null = null;
  let prevTotal = 0;
  let index = 100;
  for (const d of dates) {
    const cur = byDate.get(d)!;
    let total = 0;
    for (const r of cur.values()) total += r.value;
    let flow = 0;
    let market = 0;
    if (prev) {
      for (const id of new Set([...cur.keys(), ...prev.keys()])) {
        const s = splitChange(prev.get(id), cur.get(id));
        flow += s.flow;
        market += s.market;
      }
      if (prevTotal > 0) index *= 1 + market / prevTotal;
    }
    out.push({ date: d, total, flow, market, index });
    prev = cur;
    prevTotal = total;
  }
  return out;
}

/** Market change over the last N calendar days, measured from the nearest earlier point. */
export function periodChange(series: DailyPoint[], days: number): { change: number; flows: number; pct: number | null; from: string } | null {
  if (series.length < 2) return null;
  const last = series[series.length - 1];
  const cutoff = addDaysIso(last.date, -days);
  let bi = 0;
  for (let i = 0; i < series.length; i++) {
    if (series[i].date <= cutoff) bi = i;
    else break;
  }
  if (bi === series.length - 1) return null;
  let change = 0;
  let flows = 0;
  for (let i = bi + 1; i < series.length; i++) {
    change += series[i].market;
    flows += series[i].flow;
  }
  const base = series[bi];
  return { change, flows, pct: base.index > 0 ? (last.index / base.index - 1) * 100 : null, from: base.date };
}

export type AttrRow = { holdingId: number; name: string; assetClass: string; start: number; end: number; change: number; changePct: number | null; live: boolean };
export type Attribution = {
  key: string;
  label: string;
  from: string | null;
  to: string | null;
  total: number; // market movement
  flows: number; // new money (added/removed holdings, cost-basis changes)
  startTotal: number; // whole portfolio on `from`
  endTotal: number; // whole portfolio on `to`
  rows: AttrRow[]; // holdings whose market value moved, largest |change| first
  unchanged: number; // holdings carried at their monthly value (no daily price)
  byClass: { assetClass: string; change: number }[];
};

/**
 * Which holdings produced the market movement between two valuation days. `days` = 0
 * means "since the previous valuation day"; otherwise the nearest day at or before N
 * calendar days ago is the base.
 */
export function readAttribution(db: Db, key: string, label: string, days: number): Attribution {
  const empty: Attribution = { key, label, from: null, to: null, total: 0, flows: 0, startTotal: 0, endTotal: 0, rows: [], unchanged: 0, byClass: [] };
  const latest = db.select({ d: sql<string | null>`max(${dailyValues.date})` }).from(dailyValues).get()?.d;
  if (!latest) return empty;
  const { dates, byDate } = loadLedger(db, addDaysIso(latest, -(Math.max(days, 1) + 14)));
  if (dates.length < 2) return empty;
  const to = dates[dates.length - 1];
  let from = dates[dates.length - 2];
  if (days > 0) {
    const cutoff = addDaysIso(to, -days);
    from = dates[0];
    for (const d of dates) {
      if (d <= cutoff) from = d;
      else break;
    }
    if (from === to) from = dates[dates.length - 2];
  }
  const start = byDate.get(from)!;
  const end = byDate.get(to)!;
  const rows: AttrRow[] = [];
  const classTotals = new Map<string, number>();
  let total = 0;
  let flows = 0;
  let startTotal = 0;
  let endTotal = 0;
  let unchanged = 0;
  for (const id of new Set([...start.keys(), ...end.keys()])) {
    const s = start.get(id);
    const e = end.get(id);
    if (s) startTotal += s.value;
    if (e) endTotal += e.value;
    const split = splitChange(s, e);
    total += split.market;
    flows += split.flow;
    if (!s || !e) continue;
    classTotals.set(e.assetClass, (classTotals.get(e.assetClass) ?? 0) + split.market);
    const live = e.source !== "snapshot";
    if (Math.abs(split.market) < 0.5) {
      if (!live) unchanged++;
      continue;
    }
    rows.push({ holdingId: id, name: e.name, assetClass: e.assetClass, start: s.value, end: e.value, change: split.market, changePct: s.value > 0 ? (split.market / s.value) * 100 : null, live });
  }
  rows.sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  const byClass = Array.from(classTotals, ([assetClass, change]) => ({ assetClass, change }))
    .filter((c) => Math.abs(c.change) >= 0.5)
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  return { key, label, from, to, total, flows, startTotal, endTotal, rows, unchanged, byClass };
}

export type PricePeak = { peakPrice: number; peakDate: string; latestPrice: number; latestDate: string };

/** Per-holding 90-day peak *price* for drawdown alerts (CALC-03: unit changes don't move it). */
export function readHoldingPeaks(db: Db, days = HISTORY_DAYS): Map<number, PricePeak> {
  const rows = db
    .select({ holdingId: dailyValues.holdingId, date: dailyValues.date, price: dailyValues.price })
    .from(dailyValues)
    .where(sql`${dailyValues.date} >= ${addDaysIso(todayIst(), -days)} and ${dailyValues.price} is not null and ${dailyValues.price} > 0`)
    .orderBy(asc(dailyValues.date))
    .all();
  const out = new Map<number, PricePeak>();
  for (const r of rows) {
    const price = r.price!;
    const cur = out.get(r.holdingId);
    if (!cur) out.set(r.holdingId, { peakPrice: price, peakDate: r.date, latestPrice: price, latestDate: r.date });
    else {
      cur.latestPrice = price;
      cur.latestDate = r.date;
      if (price > cur.peakPrice) {
        cur.peakPrice = price;
        cur.peakDate = r.date;
      }
    }
  }
  return out;
}

/**
 * Drops a holding's daily history. DAILY-10: after its ticker or scheme code changes, every
 * stored price belongs to the old instrument — keeping them would read the switch as a
 * one-day market move and leave a permanent step in the performance index.
 */
export function clearHoldingHistory(db: Db, holdingId: number): number {
  return db.delete(dailyValues).where(eq(dailyValues.holdingId, holdingId)).run().changes;
}

/**
 * Drops the daily rows belonging to one month. DATA-09: `daily_values` has no foreign key to
 * `snapshots`, so deleting a monthly update would otherwise leave Today and the 90-day chart
 * reporting values derived from a month that no longer exists.
 */
export function clearMonthHistory(db: Db, month: string): number {
  return db.delete(dailyValues).where(sql`${dailyValues.date} like ${`${month}-%`}`).run().changes;
}

/** Benchmark closes aligned to the portfolio series dates (forward-filled). */
export function readBenchmark(db: Db, dates: string[]): Map<string, number> {
  // DAILY-07: never project the first stored close backwards — the comparison would claim
  // the index barely moved over a window it has no data for.
  return forwardFill(readMarketHistory(db, BENCHMARK_SYMBOL), dates, { fillBefore: false });
}

// ---------- Check-ins ----------

export function checkIn(db: Db): { streak: number; total: number; isNew: boolean } {
  const today = todayIst();
  const before = db.select().from(checkins).where(eq(checkins.date, today)).get();
  if (!before) db.insert(checkins).values({ date: today }).onConflictDoNothing().run();
  const { streak, total } = readStreak(db);
  return { streak, total, isNew: !before };
}

/** Consecutive days checked in, counting back from today (or yesterday if not yet today). */
export function readStreak(db: Db): { streak: number; total: number; checkedInToday: boolean } {
  const today = todayIst();
  const dates = db.select().from(checkins).orderBy(desc(checkins.date)).all().map((r) => r.date);
  const checkedInToday = dates[0] === today;
  let cursor = checkedInToday ? today : addDaysIso(today, -1);
  let streak = 0;
  for (const d of dates) {
    if (d === cursor) {
      streak++;
      cursor = addDaysIso(cursor, -1);
    } else if (d < cursor) break;
  }
  return { streak, total: dates.length, checkedInToday };
}

export type HoldingDailyPoint = {
  date: string;
  value: number;
  invested: number | null;
  price: number | null;
  flow: number; // new money that day (SIPs, top-ups, corrections) — never a gain
  market: number; // market movement that day
  index: number; // performance index (100 at the holding's first point), flow-free
};

/**
 * One holding's daily history, oldest first, with the same flow/market split as the
 * portfolio series (DAILY-02: cost-basis changes are flows, never gains). Days where
 * the holding has no ledger row are skipped; a gap resets the split's baseline but the
 * index continues, so re-added holdings don't book their return as a jump.
 */
export function readHoldingDaily(db: Db, holdingId: number, days = HISTORY_DAYS): HoldingDailyPoint[] {
  const { dates, byDate } = loadLedger(db, addDaysIso(todayIst(), -days));
  const out: HoldingDailyPoint[] = [];
  let prev: ReturnType<typeof loadLedger>["byDate"] extends Map<string, Map<number, infer R>> ? R | undefined : never = undefined;
  let index = 100;
  for (const d of dates) {
    const cur = byDate.get(d)!.get(holdingId);
    if (!cur) {
      prev = undefined;
      continue;
    }
    const { flow, market } = prev ? splitChange(prev, cur) : { flow: 0, market: 0 };
    if (prev && prev.value > 0) index *= 1 + market / prev.value;
    out.push({ date: d, value: cur.value, invested: cur.invested, price: cur.price, flow, market, index });
    prev = cur;
  }
  return out;
}
