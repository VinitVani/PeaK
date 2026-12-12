import type { EntryRow, HoldingMeta } from "./finance";

/**
 * The tax lens: an ESTIMATE of unrealized capital-gains tax on listed equity (shares +
 * equity mutual funds), built by reconstructing FIFO lots from the monthly units record.
 * Everything else (debt at slab, gold's mixed rules, EPF/PPF exemptions) is deliberately
 * out of scope and said so in the UI — a wrong number is worse than no number.
 *
 * Rules live in TAX_RULES only. They reflect the post-July-2024 regime; the `asOf`
 * label must be shown next to every figure so a rule change is a one-line edit here
 * and visibly dated everywhere.
 */
export const TAX_RULES = {
  asOf: "FY 2025-26 rules",
  /** Listed equity becomes long-term after this many months. */
  equityLtMonths: 12,
  /** LTCG rate on listed equity above the exemption (Section 112A). */
  equityLtRatePct: 12.5,
  /** STCG rate on listed equity (Section 111A). */
  equityStRatePct: 20,
  /** LTCG exempt per financial year across all listed equity. */
  ltExemptionPerYear: 125000,
} as const;

export type TaxLot = { month: string; units: number; price: number; ageMonths: number; longTerm: boolean };

export type HoldingTaxRow = {
  holdingId: number;
  name: string;
  /** Unrealized gain on lots held ≤ 12 months, at today's price. */
  stGain: number;
  /** Unrealized gain on lots held > 12 months. */
  ltGain: number;
  /** Current value sitting in short-term lots (what selling today would touch). */
  stValue: number;
  ltValue: number;
  /** Months until the oldest short-term lot turns long-term (null = none short-term). */
  monthsToLongTerm: number | null;
  lots: TaxLot[];
};

export type TaxView = {
  rows: HoldingTaxRow[];
  totals: {
    stGain: number;
    ltGain: number;
    /** LT gain that would actually be taxed after the yearly exemption. */
    ltTaxable: number;
    /** Estimated tax if everything were sold today. */
    estTax: number;
    /** Unused LTCG exemption this year — the harvesting headroom. */
    exemptionHeadroom: number;
  };
  /** Holdings excluded from the estimate (debt/gold/EPF/…): named so the gap is honest. */
  excluded: string[];
};

const monthsBetween = (fromMonth: string, toIso: string) => {
  const [fy, fm] = fromMonth.split("-").map(Number);
  const [ty, tm] = [Number(toIso.slice(0, 4)), Number(toIso.slice(5, 7))];
  return (ty - fy) * 12 + (tm - fm);
};

/** Listed-equity holdings only: direct stock, or an equity-class mutual fund. */
export const isListedEquity = (h: Pick<HoldingMeta, "type" | "assetClass">) => h.type === "stock" || (h.type === "mf" && h.assetClass === "equity");

/**
 * FIFO lots from the monthly units record: a rise in units that month is a buy at that
 * month's price; a fall consumes the oldest lots first. Months without a usable
 * units+price pair break the chain, so the whole holding returns null (estimate refused,
 * not guessed).
 */
export function holdingTax(meta: Pick<HoldingMeta, "id" | "name">, entries: EntryRow[], currentPrice: number | null, todayIso: string): HoldingTaxRow | null {
  const rows = [...entries].sort((a, b) => a.month.localeCompare(b.month)).filter((e) => e.value > 0 || e.units !== null);
  if (rows.length === 0) return null;
  const lots: { month: string; units: number; price: number }[] = [];
  let prevUnits = 0;
  for (const e of rows) {
    if (e.units === null || e.price === null || e.price <= 0) return null; // chain broken — refuse
    const delta = e.units - prevUnits;
    if (delta > 1e-9) {
      lots.push({ month: e.month, units: delta, price: e.price });
    } else if (delta < -1e-9) {
      let toSell = -delta;
      while (toSell > 1e-9 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(lot.units, toSell);
        lot.units -= take;
        toSell -= take;
        if (lot.units <= 1e-9) lots.shift();
      }
    }
    prevUnits = e.units;
  }
  const price = currentPrice ?? rows[rows.length - 1].price;
  if (price === null || price <= 0) return null;

  let stGain = 0;
  let ltGain = 0;
  let stValue = 0;
  let ltValue = 0;
  let monthsToLongTerm: number | null = null;
  const outLots: TaxLot[] = lots.map((l) => {
    // A lot bought "in month M" dates from that month's snapshot (month-end).
    const age = monthsBetween(l.month, todayIso);
    const longTerm = age > TAX_RULES.equityLtMonths;
    const gain = l.units * (price - l.price);
    if (longTerm) {
      ltGain += gain;
      ltValue += l.units * price;
    } else {
      stGain += gain;
      stValue += l.units * price;
      const wait = TAX_RULES.equityLtMonths - age + 1;
      if (monthsToLongTerm === null || wait < monthsToLongTerm) monthsToLongTerm = Math.max(0, wait);
    }
    return { month: l.month, units: l.units, price: l.price, ageMonths: age, longTerm };
  });
  return { holdingId: meta.id, name: meta.name, stGain, ltGain, stValue, ltValue, monthsToLongTerm, lots: outLots };
}

/** Portfolio-level roll-up with the yearly exemption applied once, across holdings. */
export function buildTaxView(rows: HoldingTaxRow[], excluded: string[]): TaxView {
  const stGain = rows.reduce((t, r) => t + r.stGain, 0);
  const ltGain = rows.reduce((t, r) => t + r.ltGain, 0);
  const ltTaxable = Math.max(0, ltGain - TAX_RULES.ltExemptionPerYear);
  const estTax = Math.max(0, stGain) * (TAX_RULES.equityStRatePct / 100) + ltTaxable * (TAX_RULES.equityLtRatePct / 100);
  const exemptionHeadroom = Math.max(0, TAX_RULES.ltExemptionPerYear - Math.max(0, ltGain));
  return { rows, totals: { stGain, ltGain, ltTaxable, estTax, exemptionHeadroom }, excluded };
}
