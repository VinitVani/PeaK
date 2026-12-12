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

export type EngineSource = "demo" | "groww" | "cas";

export const SOURCE_LABELS: Record<EngineSource, string> = {
  demo: "demo portfolio",
  groww: "your Groww order history",
  cas: "your CAS statements",
};

export type EngineHealth = {
  status: "ok";
  version: string;
  source: EngineSource;
  holdings: number;
  fund_disclosures: number;
  loaded_at: string;
};

/** Every rupee figure arrives with a preformatted `*_inr` string; display those, never reformat. */
export type EngineTotals = {
  value: number;
  value_inr: string;
  invested: number;
  invested_inr: string;
  unrealised_pnl: number;
  unrealised_pnl_inr: string;
  absolute_return_pct: number | null;
  portfolio_xirr_pct: number | null;
  value_without_cost_basis: number;
  value_without_cost_basis_inr: string;
  xirr_covers_value: number;
  xirr_covers_value_inr: string;
  xirr_excludes_value: number;
  xirr_excludes_value_inr: string;
};

export type EngineHolding = {
  name: string;
  kind: string;
  asset_class: string;
  value: number;
  value_inr: string;
  /** null when the cost basis is unknown; never treat as zero. */
  invested: number | null;
  invested_inr: string | null;
  unrealised_pnl: number | null;
  unrealised_pnl_inr: string | null;
  pct_of_portfolio: number;
  xirr_pct: number | null;
  has_history: boolean;
  amfi_code: string | null;
};

export type EngineAllocation = {
  asset_class: string;
  value: number;
  value_inr: string;
  actual_pct: number;
};

export type EngineTax = {
  covers_value: number;
  covers_value_inr: string;
  excludes_value: number;
  excludes_value_inr: string;
  basis: { finance_act: string; equity_ltcg_exemption_inr: string; equity_ltcg_months: number; nonequity_ltcg_months: number };
  summary: Record<string, number>;
  summary_inr: {
    equity_ltcg_inr: string;
    equity_stcg_inr: string;
    nonequity_ltcg_inr: string;
    nonequity_stcg_inr: string;
    ltcg_exemption_used_inr: string;
    ltcg_exemption_left_inr: string;
    estimated_equity_tax_inr: string;
  };
  approaching_long_term: { holding: string; lot_date: string; days_to_long_term: number; unrealised_gain: number; unrealised_gain_inr: string }[];
};

export type EngineReport = {
  source: EngineSource;
  report: {
    as_of: string;
    totals: EngineTotals;
    allocation: EngineAllocation[];
    concentration: unknown;
    holdings: EngineHolding[];
    tax: EngineTax;
    warnings: string[];
    look_through?: unknown;
  };
};

export type EngineTool = { name: string; description: string; parameters: Record<string, unknown> };

export type EngineToolResult = { tool: string; source: EngineSource; result: Record<string, unknown> };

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

export function engineReport(timeoutMs = 15_000) {
  return request<EngineReport>("/report", {}, timeoutMs);
}

export function engineTools(timeoutMs = 5000) {
  return request<{ tools: EngineTool[] }>("/tools", {}, timeoutMs);
}

/** Some tools fetch NAV history over the network, so the default ceiling is generous. */
export function callEngineTool(name: string, args: Record<string, unknown> = {}, timeoutMs = 60_000) {
  return request<EngineToolResult>(
    `/tools/${encodeURIComponent(name)}`,
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ arguments: args }) },
    timeoutMs,
  );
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

/** Month-end figures per Groww fund. The first call downloads NAV histories, so it can be slow. */
export function engineGrowwMonthly(timeoutMs = 180_000) {
  return request<GrowwMonthly>("/groww/monthly", {}, timeoutMs);
}

let xirrCache: { at: number; byCode: Map<string, number> } | null = null;

/**
 * The engine's transaction-based XIRR per AMFI code, as a fraction (0.124 = 12.4%).
 * Cached for a minute and given a short timeout: every page asks for it, and a stopped
 * engine must not slow them down. Empty when the engine isn't reading real statements.
 */
export async function engineXirrByCode(): Promise<Map<string, number>> {
  if (xirrCache && Date.now() - xirrCache.at < 60_000) return xirrCache.byCode;
  const res = await engineReport(1500);
  const byCode = new Map<string, number>();
  if (res.ok && res.data.source !== "demo") {
    for (const h of res.data.report.holdings) {
      if (h.amfi_code && h.xirr_pct !== null && h.value > 0) byCode.set(h.amfi_code, h.xirr_pct / 100);
    }
  }
  xirrCache = { at: Date.now(), byCode };
  return byCode;
}
