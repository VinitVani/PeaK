import { asc, eq } from "drizzle-orm";
import { todayIst } from "./format";
import { marketCache, marketHistory, type Db } from "./db";
import { FX_SYMBOL, TROY_OUNCE_GRAMS, combinePct, fetchYahooBatch, type PricePoint, type Quote } from "./prices";
import { MARKET_SYMBOLS } from "./types";

export type MarketQuote = { symbol: string; label: string; kind: "index" | "gold" | "fx"; price: number | null; dayChangePct: number | null; priceDate: string | null; fetchedAt: string };

/**
 * Fetches the index / gold / FX tiles in one Yahoo call and stores them. Gold is converted
 * to ₹/gram. DAILY-03: each quote is also written to market_history, so the benchmark line
 * keeps moving after the one-off backfill.
 */
export async function refreshMarket(db: Db): Promise<MarketQuote[]> {
  const symbols = MARKET_SYMBOLS.map((m) => m.symbol);
  if (!symbols.includes(FX_SYMBOL)) symbols.push(FX_SYMBOL);
  const batch = await fetchYahooBatch(symbols);
  const fetchedAt = new Date().toISOString();
  const today = todayIst();
  const fx = batch.get(FX_SYMBOL);

  db.transaction((tx) => {
    for (const m of MARKET_SYMBOLS) {
      let q: Quote | undefined = batch.get(m.symbol);
      if (!q) continue;
      if (m.kind === "gold") {
        // CALC-10: without USD/INR we can't express gold in rupees — keep the previous tile.
        if (!fx) continue;
        q = { ...q, price: Math.round((q.price * fx.price) / TROY_OUNCE_GRAMS), dayChangePct: combinePct(q.dayChangePct, fx.dayChangePct) };
      }
      tx.insert(marketCache)
        .values({ symbol: m.symbol, price: q.price, dayChangePct: q.dayChangePct, priceDate: q.priceDate, fetchedAt })
        .onConflictDoUpdate({ target: marketCache.symbol, set: { price: q.price, dayChangePct: q.dayChangePct, priceDate: q.priceDate, fetchedAt } })
        .run();
      const date = q.priceDate && q.priceDate <= today ? q.priceDate : today;
      tx.insert(marketHistory)
        .values({ symbol: m.symbol, date, close: q.price })
        .onConflictDoUpdate({ target: [marketHistory.symbol, marketHistory.date], set: { close: q.price } })
        .run();
    }
  });
  return readMarket(db);
}

export function readMarket(db: Db): MarketQuote[] {
  const rows = new Map(db.select().from(marketCache).all().map((r) => [r.symbol, r]));
  return MARKET_SYMBOLS.map((m) => {
    const r = rows.get(m.symbol);
    return { ...m, price: r?.price ?? null, dayChangePct: r?.dayChangePct ?? null, priceDate: r?.priceDate ?? null, fetchedAt: r?.fetchedAt ?? "" };
  });
}

export function writeMarketHistory(db: Db, symbol: string, points: PricePoint[]) {
  if (points.length === 0) return;
  db.transaction((tx) => {
    for (const p of points) {
      tx.insert(marketHistory)
        .values({ symbol, date: p.date, close: p.price })
        .onConflictDoUpdate({ target: [marketHistory.symbol, marketHistory.date], set: { close: p.price } })
        .run();
    }
  });
}

export function readMarketHistory(db: Db, symbol: string): PricePoint[] {
  return db
    .select()
    .from(marketHistory)
    .where(eq(marketHistory.symbol, symbol))
    .orderBy(asc(marketHistory.date))
    .all()
    .map((r) => ({ date: r.date, price: r.close }));
}
