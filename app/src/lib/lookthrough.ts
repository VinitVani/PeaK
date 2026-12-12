import type { AssetClass, HoldingType } from "./types";

// Pure look-through: splits every holding into what it actually owns, so the portfolio
// reads as "₹1L in ICICI Bank" instead of "₹10L in HDFC Flexi Cap". No DB or network
// access — fund portfolios come in as data (see fund-portfolios.ts).

/** One line of a fund's disclosed portfolio, trimmed to what the look-through needs. */
export type FundRow = {
  name: string;
  nature: string; // EQUITY | DEBT | CASH | MF | REALEST | …
  instrument: string; // Equity, Futures, Call Option, Foreign - Equity, Debenture, …
  sector: string | null;
  pct: number; // % of the fund (can be negative: net payables, short futures)
  id: string | null; // Groww security id — one per company for shares, one per issue for bonds
};

export type FundPortfolio = { growwId: string; name: string; asOf: string | null; rows: FundRow[] };

export type ExposureKind = "equity" | "foreign" | "debt" | "reit" | "cash" | "derivative" | "fund" | "holding";

export const EXPOSURE_KIND_LABELS: Record<ExposureKind, string> = {
  equity: "Shares",
  foreign: "Foreign shares",
  debt: "Bonds & debt",
  reit: "REITs & InvITs",
  cash: "Cash inside funds",
  derivative: "Derivatives",
  fund: "Funds & ETFs (not split)",
  holding: "Other holdings",
};

// Fixed colour per kind (never by rank). Shares use the equity blues, bonds the debt slot.
export const KIND_COLOR: Record<ExposureKind, string> = {
  equity: "var(--c-eq-active)",
  foreign: "var(--c-eq-index)",
  debt: "var(--c-debt)",
  reit: "var(--c-hybrid)",
  cash: "var(--c-cash)",
  derivative: "var(--c-neutral)",
  fund: "var(--c-gold)",
  holding: "var(--c-other)",
};

/** How each holding is looked through. */
export type HoldingLook =
  | { kind: "fund"; portfolio: FundPortfolio } // split using the fund's portfolio
  | { kind: "stock"; stockId: string; name: string } // a direct share, keyed like fund rows
  | { kind: "single"; reason: string; etf?: boolean }; // kept whole: ETF, unmatched fund, bank, FD, PPF, …

export type LookHolding = { id: number; name: string; type: HoldingType; assetClass: AssetClass; symbol: string | null; value: number };

export type Via = { holdingId: number; name: string; amount: number; pctOfHolding: number };

export type Exposure = {
  key: string;
  kind: ExposureKind;
  name: string;
  sector: string | null;
  assetClass: AssetClass; // colour slot
  amount: number;
  pct: number; // of the whole portfolio
  via: Via[];
};

export type FundBreakdown = {
  holdingId: number;
  name: string;
  value: number;
  asOf: string | null;
  source: string; // the Groww fund it was split with
  rows: { key: string; name: string; kind: ExposureKind; pctOfFund: number; amount: number }[];
};

export type LookThrough = {
  total: number;
  exposures: Exposure[]; // biggest first
  funds: FundBreakdown[];
  byKind: { kind: ExposureKind; amount: number; pct: number }[];
  sectors: { sector: string; amount: number; pct: number }[]; // shares only
  splitValue: number; // value that was split into underlying securities
  unsplit: { holdingId: number; name: string; value: number; reason: string }[];
  asOf: string | null; // oldest fund portfolio date in use
};

// ---------- Name normalisation ----------

const COMPANY_NOISE = new Set(["ltd", "limited", "the", "pvt", "private", "co", "inc", "corp", "corpn", "corporation", "corportion", "company", "plc"]);

// Issuers that funds disclose under an abbreviation in one place and in full in another.
const COMPANY_ALIASES: [RegExp, string][] = [
  [/^bpcl$/, "bharat petroleum"],
  [/^hpcl$/, "hindustan petroleum"],
  [/^iocl?$/, "indian oil"],
  [/^rural electrification$/, "rec"],
  [/^nabard$/, "national bank for agriculture and rural development"],
  [/^sidbi$/, "small industries development bank of india"],
  [/^exim bank$|^export import bank$/, "export import bank of india"],
  [/^pfc$/, "power finance"],
  [/^hudco$/, "housing and urban development"],
  [/^irfc$/, "indian railway finance"],
  [/^sbi$/, "state bank of india"],
];

/** "Dixon Technologies (India) Ltd." and "DIXON TECHNOLOGIES (INDIA) LIMITED" → "dixon technologies india". */
export function normCompany(s: string): string {
  const n = s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w && !COMPANY_NOISE.has(w))
    .join(" ");
  for (const [re, to] of COMPANY_ALIASES) if (re.test(n)) return to;
  return n;
}

// Fund houses that disclose a sibling fund under a different brand name.
const FUND_ALIASES: [RegExp, string][] = [
  [/\bppfas\b/g, "parag parikh"],
  [/\bicici pru\b/g, "icici prudential"],
  [/\baditya birla sun life\b|\babsl\b/g, "aditya birla sun life"],
];
const FUND_NOISE = new Set(["direct", "regular", "plan", "growth", "option", "idcw", "dividend", "payout", "reinvestment", "fund", "the", "scheme", "dir", "gr"]);

/** "PPFAS Liquid Fund Direct - Growth" and "Parag Parikh Liquid Fund" → "parag parikh liquid". */
export function normFundName(s: string): string {
  let t = s.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  for (const [re, to] of FUND_ALIASES) t = t.replace(re, to);
  return t
    .split(" ")
    .filter((w) => w && !FUND_NOISE.has(w))
    .join(" ");
}

const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const DERIVATIVE_TAIL = new RegExp(`\\s+(?:[\\d.]+\\s+(?:call|put)\\b|(?:${MONTHS})[a-z]*\\s+\\d{4}\\b).*$`, "i");

/** "Reliance Industries Limited September 2026 Future" / "JSW ENERGY LTD.-SEP2026" → the company. */
export function derivativeUnderlying(name: string): string {
  return name.replace(new RegExp(`-(?:${MONTHS})\\d{2,4}$`, "i"), "").replace(DERIVATIVE_TAIL, "").trim();
}

const ISSUE_TOKEN = /^(?:sr|series|tr|tranche|op|strpp|rr|ncd|ncds|bd|bond|bonds|cd|cp|loa|ptc|zcb|mld|fv|fvrs.*|sec|step|frb)$/i;
const MONTH_WORD = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;

/** "LIC HOUSING FINANCE LTD TR 454 7.58 NCD 23MR35 FVRS1LAC" → "LIC HOUSING FINANCE LTD". */
export function debtIssuer(name: string): string {
  const out: string[] = [];
  const clean = name.replace(/^[^A-Za-z0-9]+/, "").replace(/\(.*$/, "").trim();
  for (const raw of clean.split(/\s+/)) {
    const tok = raw.replace(/[-.,*]+$/, "");
    if (!tok) continue;
    // A leading number is part of the name (360 ONE, Network18); later ones start the issue details.
    if ((out.length > 0 && (/\d/.test(tok) || MONTH_WORD.test(tok))) || ISSUE_TOKEN.test(tok)) break;
    out.push(tok);
  }
  return out.join(" ") || name;
}

const SMALL_WORDS = new Set(["and", "of", "for", "the", "in"]);
const ACRONYMS = new Set(["lic", "rec", "idbi", "icici", "hdfc", "hsbc", "smfg", "jtpm", "tmf", "ntpc", "iifl", "bpcl", "hpcl", "pnb", "hdb", "dlf", "tvs", "jm", "sbi", "irfc", "pfc", "hudco", "reit", "invit", "l&t", "ss", "sd"]);
/** Upper-case issuer names read badly in a table; known acronyms (LIC, REC, ICICI) stay upper-case. */
function tidyCase(s: string): string {
  if (s !== s.toUpperCase()) return s;
  return s
    .toLowerCase()
    .split(" ")
    .map((w, i) => (i > 0 && SMALL_WORDS.has(w) ? w : ACRONYMS.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

// ---------- Classification ----------

type Entity = { key: string; kind: ExposureKind; name: string; sector: string | null; assetClass: AssetClass };

/** Company names and ids seen across every portfolio, so one company gets one key everywhere. */
export type NameIndex = { idByName: Map<string, string>; nameById: Map<string, string>; reitIds: Set<string> };

export function buildNameIndex(portfolios: FundPortfolio[], direct: { id: string; name: string }[] = []): NameIndex {
  const idByName = new Map<string, string>();
  const nameById = new Map<string, string>();
  const reitIds = new Set<string>();
  for (const p of portfolios) {
    for (const r of p.rows) {
      if (!r.id) continue;
      if (r.nature === "REALEST") reitIds.add(r.id);
      if (r.nature !== "EQUITY" && r.nature !== "REALEST") continue;
      if (!nameById.has(r.id)) nameById.set(r.id, r.name);
      const n = normCompany(r.name);
      if (n && !idByName.has(n)) idByName.set(n, r.id);
    }
  }
  for (const d of direct) {
    if (!nameById.has(d.id)) nameById.set(d.id, d.name);
    const n = normCompany(d.name);
    if (n && !idByName.has(n)) idByName.set(n, d.id);
  }
  return { idByName, nameById, reitIds };
}

const cleanSector = (s: string | null) => (s && s !== "Unspecified" && s !== "Entities" ? s : null);

const shareEntity = (id: string, idx: NameIndex, fallbackName: string, sector: string | null): Entity =>
  idx.reitIds.has(id)
    ? { key: `reit:${id}`, kind: "reit", name: idx.nameById.get(id) ?? fallbackName, sector, assetClass: "other" }
    : { key: `eq:${id}`, kind: "equity", name: idx.nameById.get(id) ?? fallbackName, sector, assetClass: "equity" };

/** Maps one fund row to the entity it is exposure to. MF rows are handled by the caller. */
export function classifyRow(r: FundRow, idx: NameIndex): Entity {
  const sector = cleanSector(r.sector);
  const inst = r.instrument.toLowerCase();

  if (r.nature === "CASH") return { key: "cash:funds", kind: "cash", name: "Cash, repo & net current assets (inside funds)", sector: null, assetClass: "cash" };

  if (r.nature === "REALEST") {
    const id = r.id ?? idx.idByName.get(normCompany(r.name));
    return id ? shareEntity(id, idx, r.name, sector) : { key: `reit:n:${normCompany(r.name)}`, kind: "reit", name: r.name, sector, assetClass: "other" };
  }

  if (r.nature === "EQUITY") {
    if (inst.includes("foreign")) {
      const ticker = r.name.match(/\(([A-Z][A-Z0-9.]*)\)\s*$/)?.[1];
      const name = r.name.replace(/\s*Forgn\.?\s*Eq\.?.*$/i, "").replace(/\s*\((?:US|USA)\)/i, "").trim();
      return { key: ticker ? `foreign:${ticker}` : `foreign:n:${normCompany(name)}`, kind: "foreign", name, sector, assetClass: "equity" };
    }
    if (inst.includes("future") || inst.includes("option")) {
      // Hedges net against the same company's shares, so a hedged position isn't counted twice.
      const underlying = derivativeUnderlying(r.name);
      const id = idx.idByName.get(normCompany(underlying));
      if (id) return shareEntity(id, idx, underlying, sector);
      return { key: `deriv:${normCompany(underlying)}`, kind: "derivative", name: `${underlying} (futures & options)`, sector, assetClass: "equity" };
    }
    const id = r.id ?? idx.idByName.get(normCompany(r.name));
    if (id) return shareEntity(id, idx, r.name, sector);
    return { key: `eq:n:${normCompany(r.name)}`, kind: "equity", name: r.name, sector, assetClass: "equity" };
  }

  if (r.nature === "DEBT") {
    if (inst.includes("swap")) return { key: "deriv:irs", kind: "derivative", name: "Interest rate swaps", sector: null, assetClass: "debt" };
    if (inst.includes("state development") || /STATE DEVELOPMENT LOAN|\bSDL\b/i.test(r.name)) {
      return { key: "debt:sdl", kind: "debt", name: "State governments (SDLs)", sector: "Sovereign", assetClass: "debt" };
    }
    if (inst.includes("goi") || inst.includes("treasury") || /\bGOI\b|GOVERNMENT OF INDIA|CENTRAL GOVERNMENT|T-?BILL/i.test(r.name)) {
      return { key: "debt:goi", kind: "debt", name: "Government of India (G-secs & T-bills)", sector: "Sovereign", assetClass: "debt" };
    }
    // Bonds, NCDs, CDs and CPs of one issuer are one exposure; kept apart from its shares.
    const issuer = debtIssuer(r.name);
    const n = normCompany(issuer);
    const shareId = idx.idByName.get(n);
    const name = shareId ? (idx.nameById.get(shareId) ?? tidyCase(issuer)) : tidyCase(issuer);
    return { key: `debt:${n}`, kind: "debt", name, sector, assetClass: "debt" };
  }

  // Anything else (gold, InvIT units under another label, …) stays as its own line.
  return { key: `other:${normCompany(r.name)}`, kind: "fund", name: r.name, sector, assetClass: "other" };
}

// ---------- Look-through ----------

/**
 * Splits every holding into exposures. `looks` says how each holding is split;
 * `children` holds the portfolios of funds that other funds own (looked through one
 * level only — a child's own fund holdings stay whole).
 */
export function buildLookThrough(holdings: LookHolding[], looks: Map<number, HoldingLook>, children: Map<string, FundPortfolio>): LookThrough {
  const total = holdings.reduce((s, h) => s + h.value, 0);
  const inUse: FundPortfolio[] = [];
  for (const l of looks.values()) if (l.kind === "fund") inUse.push(l.portfolio);
  const idx = buildNameIndex(
    [...inUse, ...children.values()],
    Array.from(looks.values()).flatMap((l) => (l.kind === "stock" ? [{ id: l.stockId, name: l.name }] : [])),
  );

  const acc = new Map<string, Exposure>();
  const viaAcc = new Map<string, Map<number, Via>>();
  const funds: FundBreakdown[] = [];
  const unsplit: LookThrough["unsplit"] = [];
  const childrenUsed: FundPortfolio[] = [];
  let splitValue = 0;

  const emit = (e: Entity, h: LookHolding, amount: number, share: number) => {
    const cur = acc.get(e.key) ?? { ...e, amount: 0, pct: 0, via: [] };
    cur.amount += amount;
    if (!cur.sector && e.sector) cur.sector = e.sector;
    acc.set(e.key, cur);
    const vm = viaAcc.get(e.key) ?? new Map<number, Via>();
    const v = vm.get(h.id) ?? { holdingId: h.id, name: h.name, amount: 0, pctOfHolding: 0 };
    v.amount += amount;
    v.pctOfHolding += share * 100;
    vm.set(h.id, v);
    viaAcc.set(e.key, vm);
  };

  const split = (p: FundPortfolio, h: LookHolding, amount: number, weight: number, depth: number, rows: Map<string, FundBreakdown["rows"][number]>) => {
    const sum = p.rows.reduce((s, r) => s + r.pct, 0);
    // Disclosures round to ~100%; rescale small drift so the fund's value is fully allocated.
    const scale = sum >= 95 && sum <= 105 ? 100 / sum : 1;
    const put = (e: Entity, share: number) => {
      emit(e, h, amount * share, weight * share);
      const row = rows.get(e.key) ?? { key: e.key, name: e.name, kind: e.kind, pctOfFund: 0, amount: 0 };
      row.pctOfFund += weight * share * 100;
      row.amount += amount * share;
      rows.set(e.key, row);
    };
    for (const r of p.rows) {
      const share = (r.pct * scale) / 100;
      if (r.nature === "MF") {
        const child = depth === 0 ? children.get(normFundName(r.name)) : undefined;
        if (child) {
          childrenUsed.push(child);
          split(child, h, amount * share, weight * share, depth + 1, rows);
        } else {
          put({ key: `fund:n:${normFundName(r.name)}`, kind: "fund", name: r.name, sector: null, assetClass: "debt" }, share);
        }
        continue;
      }
      put(classifyRow(r, idx), share);
    }
    if (scale === 1 && Math.abs(100 - sum) > 0.01) {
      put({ key: `fund:rest:${p.growwId}`, kind: "fund", name: `${p.name} — not disclosed`, sector: null, assetClass: h.assetClass }, (100 - sum) / 100);
    }
  };

  for (const h of holdings) {
    if (h.value === 0) continue;
    const look = looks.get(h.id) ?? { kind: "single", reason: "" };
    if (look.kind === "fund") {
      const rows = new Map<string, FundBreakdown["rows"][number]>();
      split(look.portfolio, h, h.value, 1, 0, rows);
      splitValue += h.value;
      funds.push({
        holdingId: h.id,
        name: h.name,
        value: h.value,
        asOf: look.portfolio.asOf,
        source: look.portfolio.name,
        rows: Array.from(rows.values()).sort((a, b) => b.amount - a.amount),
      });
    } else if (look.kind === "stock") {
      emit(shareEntity(look.stockId, idx, look.name, null), h, h.value, 1);
      splitValue += h.value;
    } else if (h.type === "stock" && !look.etf) {
      // An unmatched share still lands on its company when a fund holds it under the same name.
      const id = idx.idByName.get(normCompany(h.name));
      emit(id ? shareEntity(id, idx, h.name, null) : { key: `eq:n:${normCompany(h.name)}`, kind: "equity", name: h.name, sector: null, assetClass: "equity" }, h, h.value, 1);
      if (look.reason) unsplit.push({ holdingId: h.id, name: h.name, value: h.value, reason: look.reason });
    } else {
      const kind = look.etf || h.type === "mf" ? "fund" : "holding";
      emit({ key: `holding:${h.id}`, kind, name: h.name, sector: null, assetClass: h.assetClass }, h, h.value, 1);
      if (look.reason) unsplit.push({ holdingId: h.id, name: h.name, value: h.value, reason: look.reason });
    }
  }

  const exposures = Array.from(acc.values())
    .filter((e) => Math.abs(e.amount) >= 0.5)
    .map((e) => ({
      ...e,
      pct: total > 0 ? (e.amount / total) * 100 : 0,
      via: Array.from(viaAcc.get(e.key)?.values() ?? []).sort((a, b) => b.amount - a.amount),
    }))
    .sort((a, b) => b.amount - a.amount);

  const kindTotals = new Map<ExposureKind, number>();
  const sectorTotals = new Map<string, number>();
  for (const e of exposures) {
    kindTotals.set(e.kind, (kindTotals.get(e.kind) ?? 0) + e.amount);
    if (e.kind === "equity" || e.kind === "foreign") {
      const s = e.sector ?? "Not classified";
      sectorTotals.set(s, (sectorTotals.get(s) ?? 0) + e.amount);
    }
  }
  const sharesTotal = Array.from(sectorTotals.values()).reduce((s, v) => s + v, 0);
  const dates = [...inUse, ...childrenUsed].map((p) => p.asOf).filter((d): d is string => !!d);

  return {
    total,
    exposures,
    funds: funds.sort((a, b) => b.value - a.value),
    byKind: Array.from(kindTotals, ([kind, amount]) => ({ kind, amount, pct: total > 0 ? (amount / total) * 100 : 0 })).sort((a, b) => b.amount - a.amount),
    sectors: Array.from(sectorTotals, ([sector, amount]) => ({ sector, amount, pct: sharesTotal > 0 ? (amount / sharesTotal) * 100 : 0 })).sort((a, b) => b.amount - a.amount),
    splitValue,
    unsplit,
    asOf: dates.length ? dates.reduce((a, b) => (a < b ? a : b)) : null,
  };
}
