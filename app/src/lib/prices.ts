import { eq, isNotNull } from "drizzle-orm";
import { activeDb, holdings, priceCache, type Db } from "./db";
import { INDIAN_TICKER_RE, type LivePrice, type PriceSource } from "./types";

export { todayIst } from "./format";

// Yahoo throttles per (IP, User-Agent); a distinct honest UA gives the app its own budget.
const UA = "Mozilla/5.0 (compatible; PeaK/1.0; personal portfolio tracker)";
export const TROY_OUNCE_GRAMS = 31.1034768;
export const GOLD_SYMBOL = "GC=F"; // COMEX gold, USD per troy ounce
export const FX_SYMBOL = "USDINR=X";
export { INDIAN_TICKER_RE };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson<T>(url: string, timeoutMs = 10000): Promise<T> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return (await res.json()) as T;
}

// Yahoo's edge throttles an IP to roughly one request per second and answers 429
// to anything faster, so every Yahoo call goes through one queue with a minimum
// gap, plus exponential backoff when a 429 still slips through. The queue lives
// on globalThis so dev HMR doesn't spawn parallel queues.
const YAHOO_MIN_GAP_MS = 1200;
type Throttle = { chain: Promise<unknown>; lastAt: number };
const throttle: Throttle = ((globalThis as { __peakYahoo?: Throttle }).__peakYahoo ??= { chain: Promise.resolve(), lastAt: 0 });

function yahooJson<T>(url: string): Promise<T> {
  const run = async (): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      const wait = throttle.lastAt + YAHOO_MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      throttle.lastAt = Date.now();
      try {
        return await getJson<T>(url);
      } catch (e) {
        const is429 = e instanceof Error && e.message.startsWith("HTTP 429");
        if (!is429 || attempt >= 3) throw e;
        await sleep(2000 * 2 ** attempt); // 2s, 4s, 8s
      }
    }
  };
  const p = throttle.chain.then(run, run);
  throttle.chain = p.catch(() => undefined);
  return p;
}

export type Quote = { price: number; priceDate: string | null; dayChangePct: number | null; name?: string };
export type PricePoint = { date: string; price: number }; // date = YYYY-MM-DD (IST)

export const istDate = (epochSeconds: number) => new Date(epochSeconds * 1000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });

/** Compounds two percentage moves, e.g. gold in USD and USD/INR → gold in INR (CALC-10). */
export function combinePct(a: number | null, b: number | null): number | null {
  if (a === null) return null;
  return ((1 + a / 100) * (1 + (b ?? 0) / 100) - 1) * 100;
}

// ---------- Mutual funds (AMFI data via mfapi.in) ----------

type MfRow = { date: string; nav: string };
type MfLatest = { meta?: { scheme_name?: string; scheme_category?: string }; data?: MfRow[]; status?: string };

const mfDate = (ddmmyyyy: string) => {
  const [d, m, y] = ddmmyyyy.split("-");
  return `${y}-${m}-${d}`;
};

/**
 * Latest NAV plus its move vs the NAV before it. A NAV is published once a day (evening),
 * so this is the fund's most recent one-day move, dated by `priceDate` — often yesterday.
 * The last two weeks are fetched so holidays and long weekends still have a previous NAV.
 */
export async function fetchMfNav(schemeCode: string): Promise<Quote> {
  const since = new Date(Date.now() - 14 * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const j = await getJson<MfLatest>(`https://api.mfapi.in/mf/${encodeURIComponent(schemeCode)}?startDate=${since}`);
  const [row, prevRow] = j.data ?? []; // newest first
  const nav = row ? Number(row.nav) : NaN;
  if (!Number.isFinite(nav) || nav <= 0) throw new Error("No NAV returned for this scheme code");
  const prev = prevRow ? Number(prevRow.nav) : NaN;
  const dayChangePct = Number.isFinite(prev) && prev > 0 ? ((nav - prev) / prev) * 100 : null;
  return { price: nav, priceDate: mfDate(row.date), dayChangePct, name: j.meta?.scheme_name };
}

/** Last `days` calendar days of NAVs, oldest first. */
export async function fetchMfHistory(schemeCode: string, days: number): Promise<PricePoint[]> {
  const j = await getJson<MfLatest>(`https://api.mfapi.in/mf/${encodeURIComponent(schemeCode)}`, 20000);
  const cutoff = new Date(Date.now() - days * 86400000).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const out: PricePoint[] = [];
  for (const r of j.data ?? []) {
    const date = mfDate(r.date);
    if (date < cutoff) break; // mfapi returns newest first
    const nav = Number(r.nav);
    if (Number.isFinite(nav) && nav > 0) out.push({ date, price: nav });
  }
  return out.reverse();
}

export async function searchMf(q: string): Promise<{ symbol: string; name: string; meta: string }[]> {
  const j = await getJson<{ schemeCode: number; schemeName: string }[]>(`https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`);
  return j.slice(0, 12).map((r) => ({ symbol: String(r.schemeCode), name: r.schemeName, meta: `Scheme ${r.schemeCode}` }));
}

// ---------- Stocks / ETFs / bonds / commodities / indices (Yahoo Finance) ----------

type SparkRow = {
  symbol: string;
  fulldayPrice?: number | null;
  fulldayChangePercent?: number | null;
  chartPreviousClose?: number | null;
  close?: (number | null)[] | null;
  timestamp?: number[] | null;
};

async function sparkBatch(symbols: string[], range: string): Promise<Record<string, SparkRow>> {
  const out: Record<string, SparkRow> = {};
  const unique = Array.from(new Set(symbols));
  for (let i = 0; i < unique.length; i += 20) {
    const chunk = unique.slice(i, i + 20);
    const j = await yahooJson<Record<string, SparkRow>>(
      `https://query1.finance.yahoo.com/v8/finance/spark?symbols=${encodeURIComponent(chunk.join(","))}&range=${range}&interval=1d`,
    );
    Object.assign(out, j);
  }
  return out;
}

/** One request for many tickers — far friendlier to Yahoo's rate limiting than per-symbol calls. */
export async function fetchYahooBatch(symbols: string[]): Promise<Map<string, Quote>> {
  const out = new Map<string, Quote>();
  const j = await sparkBatch(symbols, "1d");
  for (const sym of new Set(symbols)) {
    const r = j[sym];
    if (!r) continue;
    const lastClose = r.close?.filter((c): c is number => typeof c === "number").at(-1);
    const price = r.fulldayPrice ?? lastClose;
    if (typeof price !== "number" || !(price > 0)) continue;
    let dayChangePct = r.fulldayChangePercent ?? null;
    if (dayChangePct === null && r.chartPreviousClose) dayChangePct = ((price - r.chartPreviousClose) / r.chartPreviousClose) * 100;
    if (dayChangePct !== null && !(dayChangePct > -100)) dayChangePct = null; // CALC-14
    const ts = r.timestamp?.at(-1);
    out.set(sym, { price, priceDate: ts ? istDate(ts) : null, dayChangePct });
  }
  return out;
}

/** Daily closes for many tickers over `range` ("3mo", "6mo", "1y"), oldest first, one request. */
export async function fetchYahooHistoryBatch(symbols: string[], range = "3mo"): Promise<Map<string, PricePoint[]>> {
  const out = new Map<string, PricePoint[]>();
  if (symbols.length === 0) return out;
  const j = await sparkBatch(symbols, range);
  for (const sym of new Set(symbols)) {
    const r = j[sym];
    if (!r?.timestamp || !r.close) continue;
    const pts: PricePoint[] = [];
    r.timestamp.forEach((t, i) => {
      const c = r.close![i];
      if (typeof c === "number" && c > 0) pts.push({ date: istDate(t), price: c });
    });
    // Same-day duplicates (e.g. an intraday point) — keep the last one.
    const byDate = new Map(pts.map((p) => [p.date, p]));
    out.set(sym, Array.from(byDate.values()));
  }
  return out;
}

type YahooSearch = {
  quotes?: { symbol: string; shortname?: string; longname?: string; exchDisp?: string; quoteType?: string }[];
};

/** CALC-07: only NSE/BSE listings are offered, because every value in PeaK is in rupees. */
export async function searchYahoo(q: string): Promise<{ symbol: string; name: string; meta: string }[]> {
  const j = await yahooJson<YahooSearch>(
    `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=20&newsCount=0&listsCount=0`,
  );
  const rows = (j.quotes ?? []).filter((r) => r.quoteType && ["EQUITY", "ETF", "MUTUALFUND"].includes(r.quoteType) && INDIAN_TICKER_RE.test(r.symbol));
  rows.sort((a, b) => Number(b.symbol.endsWith(".NS")) - Number(a.symbol.endsWith(".NS")));
  return rows.slice(0, 10).map((r) => ({
    symbol: r.symbol,
    name: r.longname ?? r.shortname ?? r.symbol,
    meta: [r.exchDisp, r.quoteType].filter(Boolean).join(" · "),
  }));
}

// ---------- Gold spot in INR per gram ----------

export function goldSpotFromBatch(batch: Map<string, Quote>): Quote {
  const gold = batch.get(GOLD_SYMBOL);
  const fx = batch.get(FX_SYMBOL);
  if (!gold || !fx) throw new Error("Gold or USD/INR quote unavailable");
  return {
    price: Math.round((gold.price * fx.price) / TROY_OUNCE_GRAMS),
    priceDate: gold.priceDate,
    dayChangePct: combinePct(gold.dayChangePct, fx.dayChangePct),
    name: "Gold spot (24k, ₹/gram)",
  };
}

// ---------- Orchestration ----------

export function describeError(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "TimeoutError") return "Timed out";
    if (e.message.startsWith("HTTP 429")) return "Yahoo is rate-limiting — try again in a minute";
    return e.message;
  }
  return String(e);
}

/** Fetches every linked, active holding and rewrites the cache. Yahoo symbols go in one batch. */
export async function refreshAllPrices(dbArg?: Db): Promise<LivePrice[]> {
  const db = dbArg ?? (await activeDb());
  const linked = db.select().from(holdings).where(isNotNull(holdings.priceSource)).all().filter((h) => h.isActive);
  const fetchedAt = new Date().toISOString();

  const yahooSymbols: string[] = [];
  for (const h of linked) {
    if (h.priceSource === "yahoo" && h.symbol) yahooSymbols.push(h.symbol);
    if (h.priceSource === "gold_spot") yahooSymbols.push(GOLD_SYMBOL, FX_SYMBOL);
  }

  let batch = new Map<string, Quote>();
  let batchError: string | null = null;
  const batchPromise = yahooSymbols.length
    ? fetchYahooBatch(yahooSymbols).then(
        (m) => (batch = m),
        (e: unknown) => (batchError = describeError(e)),
      )
    : Promise.resolve();

  const mfPromises = new Map<number, Promise<Quote>>();
  for (const h of linked) if (h.priceSource === "mfapi" && h.symbol) mfPromises.set(h.id, fetchMfNav(h.symbol));

  await Promise.all([batchPromise, ...Array.from(mfPromises.values()).map((p) => p.catch(() => null))]);

  type Result = { holdingId: number; source: PriceSource; quote: Quote | null; error: string | null };
  const results: Result[] = [];
  for (const h of linked) {
    const source = h.priceSource as PriceSource;
    let quote: Quote | null = null;
    let error: string | null = null;
    try {
      if (source === "mfapi") {
        if (!h.symbol) throw new Error("No scheme code set");
        quote = await mfPromises.get(h.id)!;
      } else if (source === "yahoo") {
        if (!h.symbol) throw new Error("No ticker set");
        if (!INDIAN_TICKER_RE.test(h.symbol)) throw new Error(`"${h.symbol}" isn't an NSE/BSE ticker — only rupee prices are supported`);
        quote = batch.get(h.symbol) ?? null;
        if (!quote) throw new Error(batchError ?? "Symbol not found");
      } else {
        if (batchError && !batch.size) throw new Error(batchError);
        quote = goldSpotFromBatch(batch);
      }
    } catch (e) {
      error = describeError(e);
    }
    results.push({ holdingId: h.id, source, quote, error });
  }

  db.transaction((tx) => {
    for (const r of results) {
      if (r.quote && !r.error) {
        const row = { price: r.quote.price, priceDate: r.quote.priceDate, dayChangePct: r.quote.dayChangePct, fetchedAt, successAt: fetchedAt, source: r.source, error: null };
        tx.insert(priceCache).values({ holdingId: r.holdingId, ...row }).onConflictDoUpdate({ target: priceCache.holdingId, set: row }).run();
      } else {
        // DAILY-04: keep the last good price and its success time; record only the failed attempt.
        tx.insert(priceCache)
          .values({ holdingId: r.holdingId, price: null, priceDate: null, dayChangePct: null, fetchedAt, successAt: null, source: r.source, error: r.error })
          .onConflictDoUpdate({ target: priceCache.holdingId, set: { fetchedAt, error: r.error, source: r.source } })
          .run();
      }
    }
  });

  return Array.from((await readPriceCache(db)).values());
}

export async function readPriceCache(dbArg?: Db): Promise<Map<number, LivePrice>> {
  const db = dbArg ?? (await activeDb());
  const rows = db.select().from(priceCache).all();
  return new Map(
    rows.map((r) => [
      r.holdingId,
      {
        holdingId: r.holdingId,
        price: r.price,
        priceDate: r.priceDate,
        dayChangePct: r.dayChangePct,
        fetchedAt: r.fetchedAt,
        source: r.source as PriceSource,
        error: r.error,
        successAt: r.successAt,
      },
    ]),
  );
}

export async function clearPriceCache(holdingId: number, dbArg?: Db) {
  const db = dbArg ?? (await activeDb());
  db.delete(priceCache).where(eq(priceCache.holdingId, holdingId)).run();
}

/** Newest *successful* refresh across the cache, or null when nothing has succeeded (DAILY-04). */
export function lastFetchedAt(cache: Map<number, LivePrice> | LivePrice[]): string | null {
  let latest: string | null = null;
  for (const p of cache.values()) if (p.successAt && (!latest || p.successAt > latest)) latest = p.successAt;
  return latest;
}
