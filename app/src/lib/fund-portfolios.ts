import { eq } from "drizzle-orm";
import { fundPortfolios, holdings, lookthroughLinks, type Db } from "./db";
import { buildLookThrough, normFundName, type FundPortfolio, type FundRow, type HoldingLook, type LookHolding } from "./lookthrough";
import { describeError } from "./prices";

// Fund portfolios (what each mutual fund holds) from Groww's public web API. Funds disclose
// monthly, so this refreshes weekly at most; the last good copy is always kept.
//
// Matching is exact, never fuzzy: a fund is linked by its AMFI scheme code or ISIN, a share
// by its NSE/BSE code. A fund owned by another fund is linked only when the normalised names
// are identical. Anything unmatched stays whole — a wrong split is worse than none.

const UA = "Mozilla/5.0 (compatible; PeaK/1.0; personal portfolio tracker)";
const GROWW = "https://groww.in/v1/api";
const GAP_MS = 250; // be polite: one request at a time
const PORTFOLIO_MAX_AGE_DAYS = 7;
const LINK_MAX_AGE_DAYS = 90;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastCallAt = 0;

async function getJson<T>(url: string): Promise<T> {
  const wait = lastCallAt + GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallAt = Date.now();
  const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return (await res.json()) as T;
}

type SearchHit = {
  entity_type: string;
  search_id: string;
  title: string;
  scheme_code: string | null;
  nse_scrip_code: string | null;
  bse_scrip_code: string | null;
  isin: string | null;
};

type SchemeDetail = {
  scheme_code?: string;
  direct_scheme_code?: string;
  regular_search_id?: string;
  scheme_name?: string;
  isin?: string;
  holdings?: {
    company_name: string;
    nature_name: string | null;
    instrument_name: string | null;
    sector_name: string | null;
    corpus_per: number | null;
    stock_search_id: string | null;
    portfolio_date: string | null;
  }[];
};

async function search(q: string, entityType?: "scheme"): Promise<SearchHit[]> {
  const type = entityType ? `&entity_type=${entityType}` : "";
  const j = await getJson<{ content?: SearchHit[] }>(`${GROWW}/search/v1/entity?app=false&page=0&size=10${type}&q=${encodeURIComponent(q)}`);
  return j.content ?? [];
}

const schemeDetail = (id: string) => getJson<SchemeDetail>(`${GROWW}/data/mf/web/v4/scheme/search/${encodeURIComponent(id)}`);

const istDay = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) : null);

function toPortfolio(id: string, d: SchemeDetail): FundPortfolio {
  const rows: FundRow[] = (d.holdings ?? [])
    .filter((h) => typeof h.corpus_per === "number" && h.company_name)
    .map((h) => ({
      name: h.company_name.trim(),
      nature: (h.nature_name ?? "").toUpperCase(),
      instrument: h.instrument_name ?? "",
      sector: h.sector_name,
      pct: h.corpus_per!,
      id: h.stock_search_id,
    }));
  return { growwId: id, name: d.scheme_name ?? id, asOf: istDay(d.holdings?.[0]?.portfolio_date ?? null), rows };
}

// ---------- Matching ----------

type Link = { target: string | null; kind: "scheme" | "stock" | "etf" | "none"; name: string | null; isin: string | null; method: string; error: string | null };

/** AMFI scheme code → Groww fund, by exact code or ISIN (direct and regular plans share a portfolio). */
async function matchScheme(code: string): Promise<Link> {
  const meta = await getJson<{ meta?: { scheme_name?: string; isin_growth?: string | null; isin_div_reinvestment?: string | null } }>(
    `https://api.mfapi.in/mf/${encodeURIComponent(code)}/latest`,
  );
  const name = meta.meta?.scheme_name;
  if (!name) return { target: null, kind: "none", name: null, isin: null, method: "none", error: "Scheme code not found at AMFI" };
  const isins = new Set([meta.meta?.isin_growth, meta.meta?.isin_div_reinvestment].filter((x): x is string => !!x));
  const base = name.split(/\s+-\s+/)[0];
  const hits = (await search(base, "scheme")).filter((h) => h.entity_type === "Scheme");

  const exact = hits.find((h) => h.scheme_code === code);
  if (exact) return { target: exact.search_id, kind: "scheme", name: exact.title, isin: null, method: "code", error: null };

  // Regular / IDCW plans: search lists the direct-growth page. Confirm via its details.
  const want = normFundName(name);
  for (const h of hits.filter((x) => normFundName(x.title) === want).slice(0, 3)) {
    const d = await schemeDetail(h.search_id);
    if (d.scheme_code === code || d.direct_scheme_code === code || (d.isin && isins.has(d.isin))) {
      return { target: h.search_id, kind: "scheme", name: h.title, isin: d.isin ?? null, method: "code", error: null };
    }
    if (d.regular_search_id) {
      const r = await schemeDetail(d.regular_search_id);
      if (r.scheme_code === code || (r.isin && isins.has(r.isin))) {
        return { target: d.regular_search_id, kind: "scheme", name: h.title, isin: r.isin ?? null, method: "code", error: null };
      }
    }
  }
  return { target: null, kind: "none", name, isin: null, method: "none", error: `No exact match for "${name}" — kept whole` };
}

/** "ICICIBANK.NS" / "532174.BO" → Groww share (or ETF) with the same exchange code. */
async function matchTicker(symbol: string): Promise<Link> {
  const [code, exch] = symbol.toUpperCase().split(".");
  const hit = (await search(code)).find((h) => (exch === "BO" ? h.bse_scrip_code === code : h.nse_scrip_code === code));
  if (!hit) return { target: null, kind: "none", name: null, isin: null, method: "none", error: `${symbol} not found — kept as its own line` };
  return { target: hit.search_id, kind: hit.entity_type === "ETF" ? "etf" : "stock", name: hit.title, isin: hit.isin, method: "symbol", error: null };
}

/** A fund held inside another fund, disclosed by name only. Identical normalised name or nothing. */
async function matchChild(name: string): Promise<Link> {
  const want = normFundName(name);
  const hits = (await search(name.replace(/\b(direct|regular|growth|plan)\b|-/gi, " ").replace(/\s+/g, " ").trim(), "scheme")).filter(
    (h) => h.entity_type === "Scheme" && normFundName(h.title) === want,
  );
  if (hits.length === 0) return { target: null, kind: "none", name, isin: null, method: "none", error: `No fund named "${name}" — kept whole` };
  return { target: hits[0].search_id, kind: "scheme", name: hits[0].title, isin: null, method: "name", error: null };
}

// ---------- Cache ----------

function readLink(db: Db, key: string) {
  return db.select().from(lookthroughLinks).where(eq(lookthroughLinks.key, key)).get() ?? null;
}

function writeLink(db: Db, key: string, l: Link) {
  const row = { target: l.target, kind: l.kind, name: l.name, isin: l.isin, method: l.method, checkedAt: new Date().toISOString(), error: l.error };
  db.insert(lookthroughLinks).values({ key, ...row }).onConflictDoUpdate({ target: lookthroughLinks.key, set: row }).run();
}

const ageDays = (iso: string | null | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 86400000 : Infinity);

async function ensureLink(db: Db, key: string, match: () => Promise<Link>, force: boolean) {
  const cur = readLink(db, key);
  if (cur?.method === "manual") return cur;
  if (cur && cur.kind !== "none" && !force && ageDays(cur.checkedAt) < LINK_MAX_AGE_DAYS) return cur;
  try {
    writeLink(db, key, await match());
  } catch (e) {
    // Keep a working link when the check itself failed (network, rate limit).
    if (cur && cur.kind !== "none") return cur;
    writeLink(db, key, { target: null, kind: "none", name: cur?.name ?? null, isin: null, method: "none", error: describeError(e) });
  }
  return readLink(db, key);
}

async function ensurePortfolio(db: Db, id: string, force: boolean): Promise<void> {
  const cur = db.select().from(fundPortfolios).where(eq(fundPortfolios.growwId, id)).get();
  if (cur?.successAt && !force && ageDays(cur.successAt) < PORTFOLIO_MAX_AGE_DAYS) return;
  const fetchedAt = new Date().toISOString();
  try {
    const p = toPortfolio(id, await schemeDetail(id));
    if (p.rows.length === 0) throw new Error("The fund's portfolio isn't disclosed yet");
    const row = { name: p.name, asOf: p.asOf, rows: JSON.stringify(p.rows), fetchedAt, successAt: fetchedAt, error: null };
    db.insert(fundPortfolios).values({ growwId: id, ...row }).onConflictDoUpdate({ target: fundPortfolios.growwId, set: row }).run();
  } catch (e) {
    const error = describeError(e);
    if (cur) db.update(fundPortfolios).set({ fetchedAt, error }).where(eq(fundPortfolios.growwId, id)).run();
    else db.insert(fundPortfolios).values({ growwId: id, name: id, asOf: null, rows: "[]", fetchedAt, successAt: null, error }).run();
  }
}

export function readPortfolio(db: Db, id: string): FundPortfolio | null {
  const r = db.select().from(fundPortfolios).where(eq(fundPortfolios.growwId, id)).get();
  if (!r) return null;
  const rows = JSON.parse(r.rows) as FundRow[];
  return rows.length ? { growwId: r.growwId, name: r.name, asOf: r.asOf, rows } : null;
}

// ---------- Which holdings are looked through ----------

type HoldingRow = typeof holdings.$inferSelect;

/** The link key for a holding, or null when it's never split (bank, FD, PPF, …). */
export function linkKey(h: Pick<HoldingRow, "type" | "symbol" | "priceSource">): string | null {
  if (!h.symbol) return null;
  if (h.priceSource === "mfapi") return `mf:${h.symbol}`;
  if (h.type === "stock" && h.priceSource === "yahoo") return `ticker:${h.symbol.toUpperCase()}`;
  return null;
}

/**
 * Matches every active fund / share and fetches fund portfolios, then the portfolios of
 * funds they own (one level). `force` re-checks everything; otherwise only stale data.
 */
export async function refreshLookThrough(db: Db, { force = false }: { force?: boolean } = {}): Promise<{ funds: number; failed: number }> {
  const active = db.select().from(holdings).all().filter((h) => h.isActive);
  const funds = new Set<string>();
  for (const h of active) {
    const key = linkKey(h);
    if (!key) continue;
    const link = await ensureLink(db, key, () => (key.startsWith("mf:") ? matchScheme(h.symbol!) : matchTicker(h.symbol!)), force);
    if (link?.kind === "scheme" && link.target) funds.add(link.target);
  }
  for (const id of funds) await ensurePortfolio(db, id, force);

  // One level down: funds that a fund owns.
  const children = new Set<string>();
  for (const id of funds) {
    for (const r of readPortfolio(db, id)?.rows ?? []) {
      if (r.nature !== "MF") continue;
      const link = await ensureLink(db, `fof:${normFundName(r.name)}`, () => matchChild(r.name), force);
      if (link?.kind === "scheme" && link.target && !funds.has(link.target)) children.add(link.target);
    }
  }
  for (const id of children) await ensurePortfolio(db, id, force);

  const ids = [...funds, ...children];
  const failed = ids.filter((id) => !readPortfolio(db, id)).length;
  return { funds: ids.length, failed };
}

/** Stores a hand-picked Groww page for a holding the matcher couldn't place. */
export function setManualLink(db: Db, key: string, target: string, kind: "scheme" | "stock") {
  writeLink(db, key, { target, kind, name: null, isin: null, method: "manual", error: null });
}

export function clearManualLink(db: Db, key: string) {
  db.delete(lookthroughLinks).where(eq(lookthroughLinks.key, key)).run();
}

/** "https://groww.in/mutual-funds/hdfc-equity-fund-direct-growth" → { kind: "scheme", id } */
export function parseGrowwUrl(raw: string): { kind: "scheme" | "stock"; id: string } | null {
  const m = raw.trim().match(/groww\.in\/(mutual-funds|stocks)\/([a-z0-9-]+)/i);
  if (!m) return null;
  return { kind: m[1].toLowerCase() === "stocks" ? "stock" : "scheme", id: m[2].toLowerCase() };
}

// ---------- Reading ----------

export type LinkStatus = { holdingId: number; name: string; key: string; kind: string; method: string; target: string | null; error: string | null; portfolioError: string | null };

/** Everything the page needs, from the cache only — never touches the network. */
export function readLookThrough(db: Db, valued: LookHolding[]) {
  const byId = new Map(db.select().from(holdings).all().map((h) => [h.id, h]));
  const looks = new Map<number, HoldingLook>();
  const status: LinkStatus[] = [];
  const children = new Map<string, FundPortfolio>();
  let lastSuccess: string | null = null;

  for (const v of valued) {
    const h = byId.get(v.id);
    const key = h ? linkKey(h) : null;
    if (!h || !key) {
      looks.set(v.id, { kind: "single", reason: "" });
      continue;
    }
    const link = readLink(db, key);
    const port = link?.kind === "scheme" && link.target ? db.select().from(fundPortfolios).where(eq(fundPortfolios.growwId, link.target)).get() : undefined;
    status.push({ holdingId: v.id, name: v.name, key, kind: link?.kind ?? "pending", method: link?.method ?? "none", target: link?.target ?? null, error: link?.error ?? null, portfolioError: port?.error ?? null });
    if (port?.successAt && (!lastSuccess || port.successAt > lastSuccess)) lastSuccess = port.successAt;

    if (!link) looks.set(v.id, { kind: "single", reason: "Not fetched yet" });
    else if (link.kind === "stock" && link.target) looks.set(v.id, { kind: "stock", stockId: link.target, name: link.name ?? v.name });
    else if (link.kind === "etf") looks.set(v.id, { kind: "single", reason: "ETF — its portfolio isn't published, so it's shown as one line", etf: true });
    else if (link.kind === "scheme" && link.target) {
      const p = readPortfolio(db, link.target);
      if (p) {
        looks.set(v.id, { kind: "fund", portfolio: p });
        for (const r of p.rows) {
          if (r.nature !== "MF") continue;
          const child = readLink(db, `fof:${normFundName(r.name)}`);
          const cp = child?.kind === "scheme" && child.target ? readPortfolio(db, child.target) : null;
          if (cp) children.set(normFundName(r.name), cp);
        }
      } else looks.set(v.id, { kind: "single", reason: port?.error ?? "Portfolio not fetched yet" });
    } else looks.set(v.id, { kind: "single", reason: link.error ?? "Not matched" });
  }

  return { result: buildLookThrough(valued, looks, children), status, lastSuccess };
}
