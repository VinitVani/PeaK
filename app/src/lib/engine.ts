/**
 * Client for the peAk analytics engine: the local Python service in ../engine
 * (start it with `npm run engine`).
 *
 * Server-side only. The browser never talks to the engine; pages and route
 * handlers call these functions. Every function returns a result instead of
 * throwing, so a page still renders when the engine isn't running.
 */

export const DEFAULT_ENGINE_URL = "http://127.0.0.1:8765";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export type EngineResult<T> = { ok: true; data: T } | { ok: false; reason: string };

export type EngineSource = "demo" | "groww";

export const SOURCE_LABELS: Record<EngineSource, string> = {
  demo: "its demo portfolio",
  groww: "your Groww reports",
};

export type EngineHealth = {
  status: "ok";
  version: string;
  source: EngineSource;
  holdings: number;
  fund_disclosures: number;
  loaded_at: string;
};

/** The engine's address. Only loopback addresses are accepted: portfolio data stays on this machine. */
export function engineUrl(): EngineResult<string> {
  const raw = process.env.PEAK_ENGINE_URL || DEFAULT_ENGINE_URL;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname)) {
      return { ok: false, reason: `PEAK_ENGINE_URL must be a local http address such as ${DEFAULT_ENGINE_URL}` };
    }
    return { ok: true, data: url.origin };
  } catch {
    return { ok: false, reason: `PEAK_ENGINE_URL is not a valid URL; use ${DEFAULT_ENGINE_URL}` };
  }
}

async function request<T>(path: string, init: RequestInit, timeoutMs: number): Promise<EngineResult<T>> {
  const base = engineUrl();
  if (!base.ok) return base;
  let res: Response;
  try {
    res = await fetch(`${base.data}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "TimeoutError";
    return {
      ok: false,
      reason: timedOut
        ? `The engine didn't answer within ${Math.round(timeoutMs / 1000)} seconds.`
        : `The engine isn't running at ${base.data}. Start it with: npm run engine`,
    };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, reason: `The engine answered HTTP ${res.status} without JSON.` };
  }
  if (!res.ok) {
    const error = (body as { error?: unknown })?.error;
    return { ok: false, reason: typeof error === "string" ? error : `The engine answered HTTP ${res.status}.` };
  }
  return { ok: true, data: body as T };
}

export function engineHealth(timeoutMs = 2500) {
  return request<EngineHealth>("/health", {}, timeoutMs);
}

export type GrowwMonth = { month: string; units: number; invested: number; nav: number; value: number };
/** A Groww fund or stock. Funds carry `amfi_code`; stocks carry `ticker` (e.g. "RELIANCE.NS") and `isin`. */
export type GrowwFund = {
  name: string;
  kind: "mf" | "stock";
  amfi_code?: string | null;
  symbol?: string;
  ticker?: string;
  /** Every symbol a stock is known by: its ticker and the symbols in its Groww orders. */
  aliases?: string[];
  isin?: string;
  asset_class: string;
  held: boolean;
  months: GrowwMonth[];
};
export type GrowwMonthly = { source: "groww"; as_of: string; statement: string[]; funds: GrowwFund[]; unmatched: string[] };

/** Month-end figures per Groww fund and stock. Slow only while the engine is still loading. */
export function engineGrowwMonthly(timeoutMs = 180_000) {
  return request<GrowwMonthly>("/groww/monthly", {}, timeoutMs);
}

export type ReportUpload = { name: string; content_b64: string };

/**
 * Hands new Groww reports to the engine. It checks each file, checks that the set still
 * reconciles, and only then switches to them; on any failure it keeps what it had and says
 * why. Slow when prices have to be fetched, so the ceiling is generous.
 */
export function engineUploadReports(files: ReportUpload[], timeoutMs = 240_000) {
  return request<{ status: "ok"; source: EngineSource; holdings: number; reports: string[] }>(
    "/groww/reports",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ files }) },
    timeoutMs,
  );
}

/** Forget cached returns, so pages show the new figures straight after an upload or sync. */
export function clearEngineCache() {
  returnsCache = null;
}

// ---------- Returns ----------

type EngineReturns = {
  source: EngineSource;
  portfolio: { xirr_pct: number | null; first_flow: string | null };
  holdings: { kind: "mf" | "stock"; amfi_code: string | null; ticker: string | null; aliases: string[]; xirr_pct: number | null; first_flow: string | null }[];
};

/** XIRR as a fraction (0.124 = 12.4%) and the date of the first transaction behind it. */
export type ReturnFigure = { xirr: number | null; firstFlow: string | null };
export type ReturnsIndex = { byKey: Map<string, ReturnFigure>; portfolio: ReturnFigure };

/** "SETFNIF50.NS" and "setfnif50" are the same stock. */
export const baseSymbol = (s: string) => s.replace(/\.(NS|BO)$/i, "").toUpperCase();

/** How a holding is looked up in the returns index: funds by AMFI code, stocks by symbol. */
export const returnKey = {
  mf: (amfiCode: string) => `mf:${amfiCode}`,
  stock: (symbol: string) => `stock:${baseSymbol(symbol)}`,
};

let returnsCache: { at: number; value: ReturnsIndex | null } | null = null;

/**
 * The engine's returns for every Groww holding and for the whole portfolio, worked out
 * from every transaction date. Null when the engine is off or isn't reading Groww reports.
 * Cached for a minute with a short timeout: every page asks, and a stopped engine must not
 * slow them down.
 */
export async function engineReturns(): Promise<ReturnsIndex | null> {
  if (returnsCache && Date.now() - returnsCache.at < 60_000) return returnsCache.value;
  const res = await request<EngineReturns>("/returns", {}, 1500);
  let value: ReturnsIndex | null = null;
  if (res.ok && res.data.source === "groww") {
    const frac = (pct: number | null) => (pct === null ? null : pct / 100);
    const byKey = new Map<string, ReturnFigure>();
    for (const h of res.data.holdings) {
      const figure = { xirr: frac(h.xirr_pct), firstFlow: h.first_flow };
      if (h.kind === "mf" && h.amfi_code) byKey.set(returnKey.mf(h.amfi_code), figure);
      if (h.kind === "stock") for (const sym of [h.ticker, ...h.aliases]) if (sym) byKey.set(returnKey.stock(sym), figure);
    }
    value = { byKey, portfolio: { xirr: frac(res.data.portfolio.xirr_pct), firstFlow: res.data.portfolio.first_flow } };
  }
  returnsCache = { at: Date.now(), value };
  return value;
}
