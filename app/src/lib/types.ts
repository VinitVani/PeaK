export const HOLDING_TYPES = [
  "bank",
  "fd",
  "mf",
  "stock",
  "bond",
  "ppf",
  "epf",
  "nps",
  "gold",
  "other",
] as const;
export type HoldingType = (typeof HOLDING_TYPES)[number];

export const ASSET_CLASSES = ["equity", "debt", "cash", "hybrid", "gold", "other"] as const;
export type AssetClass = (typeof ASSET_CLASSES)[number];

export const HOLDING_TYPE_LABELS: Record<HoldingType, string> = {
  bank: "Bank account",
  fd: "Fixed deposit",
  mf: "Mutual fund",
  stock: "Stock",
  bond: "Bond",
  ppf: "PPF",
  epf: "EPF",
  nps: "NPS",
  gold: "Gold",
  other: "Other",
};

export const ASSET_CLASS_LABELS: Record<AssetClass, string> = {
  equity: "Equity",
  debt: "Debt",
  cash: "Cash",
  hybrid: "Hybrid",
  gold: "Gold",
  other: "Other",
};

// Sensible default class per type; the user can override (e.g. a debt MF).
export const DEFAULT_ASSET_CLASS: Record<HoldingType, AssetClass> = {
  bank: "cash",
  fd: "debt",
  mf: "equity",
  stock: "equity",
  bond: "debt",
  ppf: "debt",
  epf: "debt",
  nps: "hybrid",
  gold: "gold",
  other: "other",
};

// Types where "invested" is meaningless and always equals value.
export const CASH_LIKE_TYPES: ReadonlySet<HoldingType> = new Set(["bank"]);

// Types that carry units × price (value derived).
export const UNIT_PRICED_TYPES: ReadonlySet<HoldingType> = new Set(["mf", "stock", "gold"]);

// Fixed categorical slot per asset class (never reassigned by rank).
// Light/dark are the validated dataviz palette steps.
export const ASSET_CLASS_COLOR: Record<AssetClass, { light: string; dark: string }> = {
  equity: { light: "#2a78d6", dark: "#3987e5" },
  debt: { light: "#eb6834", dark: "#d95926" },
  cash: { light: "#1baf7a", dark: "#199e70" },
  hybrid: { light: "#eda100", dark: "#c98500" },
  gold: { light: "#e87ba4", dark: "#d55181" },
  other: { light: "#008300", dark: "#008300" },
};

export const PRICE_SOURCES = ["mfapi", "yahoo", "gold_spot"] as const;

/** CALC-07: stock/ETF tickers must be NSE (.NS) or BSE (.BO) listings — every value in PeaK is in rupees. */
export const INDIAN_TICKER_RE = /^[A-Z0-9&_.-]+\.(NS|BO)$/i;
export type PriceSource = (typeof PRICE_SOURCES)[number];

export const PRICE_SOURCE_LABELS: Record<PriceSource, string> = {
  mfapi: "AMFI NAV via mfapi.in",
  yahoo: "Yahoo Finance",
  gold_spot: "Gold spot, ₹/gram (intl. price × USD/INR)",
};

/** Which live sources make sense for each holding type (first = default). */
export const SOURCES_FOR_TYPE: Record<HoldingType, PriceSource[]> = {
  bank: [],
  fd: [],
  mf: ["mfapi"],
  stock: ["yahoo"],
  bond: ["yahoo"],
  ppf: [],
  epf: [],
  nps: [],
  gold: ["gold_spot", "yahoo"],
  other: ["yahoo", "mfapi"],
};

export type LivePrice = {
  holdingId: number;
  price: number | null;
  priceDate: string | null; // YYYY-MM-DD
  dayChangePct: number | null;
  fetchedAt: string; // ISO — last attempt
  source: PriceSource;
  error: string | null; // error from the last attempt (the price may be an older good one)
  successAt: string | null; // ISO — last successful refresh
};

export type Settings = {
  // Target allocation in percent, keyed by asset class. Missing = no target.
  targets: Partial<Record<AssetClass, number>>;
  // Monthly expenses in INR, used for the emergency-fund insight.
  monthlyExpenses: number | null;
  // Optional daily digest to a Telegram chat (user supplies their own bot).
  telegram: { botToken: string; chatId: string } | null;
  // Local time (IST, "HH:MM") at which the daily capture + digest runs.
  dailyTime: string;
  // Local model (Ollama) that writes the monthly review; null = not set up.
  ai: { baseUrl: string; model: string } | null;
  // The goal line: target corpus in INR, optional target month ("YYYY-MM"), optional
  // planned monthly investing (null = use the portfolio's own recent average).
  goal: { amount: number; date: string | null; monthly: number | null } | null;
};

export const DEFAULT_SETTINGS: Settings = { targets: {}, monthlyExpenses: null, telegram: null, dailyTime: "18:30", ai: null, goal: null };

/** Index / commodity quotes shown on the Today page. Order = display order. */
export const MARKET_SYMBOLS: { symbol: string; label: string; kind: "index" | "gold" | "fx" }[] = [
  { symbol: "^NSEI", label: "Nifty 50", kind: "index" },
  { symbol: "^BSESN", label: "Sensex", kind: "index" },
  { symbol: "NIFTY_MIDCAP_100.NS", label: "Nifty Midcap 100", kind: "index" },
  { symbol: "GC=F", label: "Gold ₹/g", kind: "gold" },
  { symbol: "USDINR=X", label: "USD / INR", kind: "fx" },
];
export const BENCHMARK_SYMBOL = "^NSEI";
