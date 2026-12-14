import type { AssetClass, HoldingType, LivePrice, PriceSource } from "./types";
import { ASSET_CLASSES } from "./types";
import { dateShort, monthEndDate, timeLabel, todayIst } from "./format";

export type CashFlow = { date: Date; amount: number };

const DAY_MS = 86400000;

/**
 * XIRR via Newton's method with a bisection fallback.
 * Returns annualised rate as a fraction (0.12 = 12%), or null if it can't be solved
 * (fewer than two flows, or no sign change).
 */
export function xirr(flows: CashFlow[]): number | null {
  const fs = flows.filter((f) => f.amount !== 0 && Number.isFinite(f.amount));
  if (fs.length < 2) return null;
  const hasNeg = fs.some((f) => f.amount < 0);
  const hasPos = fs.some((f) => f.amount > 0);
  if (!hasNeg || !hasPos) return null;

  const t0 = Math.min(...fs.map((f) => f.date.getTime()));
  const years = fs.map((f) => (f.date.getTime() - t0) / (365.25 * DAY_MS));
  const amounts = fs.map((f) => f.amount);

  const npv = (r: number) => amounts.reduce((s, a, i) => s + a / Math.pow(1 + r, years[i]), 0);
  const dnpv = (r: number) => amounts.reduce((s, a, i) => s - (years[i] * a) / Math.pow(1 + r, years[i] + 1), 0);

  let r = 0.1;
  for (let i = 0; i < 50; i++) {
    const f = npv(r);
    const d = dnpv(r);
    if (!Number.isFinite(f) || !Number.isFinite(d) || Math.abs(d) < 1e-12) break;
    const next = r - f / d;
    if (!Number.isFinite(next) || next <= -0.9999999) break;
    if (Math.abs(next - r) < 1e-9) return next;
    r = next;
  }

  // Bisection. Widen the upper bound for very large gains, the lower bound for near-total losses.
  const sameSign = (a: number, b: number) => !Number.isFinite(a) || !Number.isFinite(b) || Math.sign(a) === Math.sign(b);
  let lo = -0.99;
  let flo = npv(lo);
  let hi = 10;
  let fhi = npv(hi);
  while (sameSign(flo, fhi) && Number.isFinite(fhi) && hi < 1e6) {
    hi *= 10;
    fhi = npv(hi);
  }
  for (const candidate of [-0.9999, -0.9999999]) {
    if (!sameSign(flo, fhi)) break;
    const f = npv(candidate);
    if (Number.isFinite(f)) {
      lo = candidate;
      flo = f;
    }
  }
  if (sameSign(flo, fhi)) {
    // CALC-13: no root in range means an essentially total loss (or an unbounded gain).
    return amounts.reduce((s, a) => s + a, 0) < 0 ? -0.9999 : null;
  }
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const fm = npv(mid);
    if (Math.abs(fm) < 1e-7) return mid;
    if (Math.sign(fm) === Math.sign(flo)) {
      lo = mid;
      flo = fm;
    } else {
      hi = mid;
    }
  }
  return (lo + hi) / 2;
}

/** Cumulative return (percent) over `days` implied by an annual rate — used below one year (CALC-06). */
export function periodReturnPct(annualRate: number, days: number): number {
  return (Math.pow(1 + annualRate, Math.max(0, days) / 365.25) - 1) * 100;
}

/** Month-end date for a month, but never later than today (the current month isn't over yet). */
function valuationDate(month: string): Date {
  const end = monthEndDate(month);
  const [y, m, d] = todayIst().split("-").map(Number);
  const today = new Date(y, m - 1, d);
  return end > today ? today : end;
}

export type EntryRow = {
  month: string;
  holdingId: number;
  invested: number;
  value: number;
  units: number | null;
  price: number | null;
};

export type HoldingMeta = {
  id: number;
  name: string;
  type: HoldingType;
  assetClass: AssetClass;
  institution: string | null;
  isActive: boolean;
};

export type MonthTotals = {
  month: string;
  invested: number;
  value: number;
  byClass: Record<AssetClass, number>;
  // Net new money vs previous month (incl. holdings added/removed), null for the first month.
  contribution: number | null;
  // Market movement of holdings present in both months, null for the first month.
  marketGain: number | null;
};

export type HoldingSummary = HoldingMeta & {
  invested: number;
  value: number;
  gain: number;
  gainPct: number | null;
  weightPct: number;
  xirr: number | null;
  /** Cumulative money-weighted return since tracking began (percent). */
  returnPct: number | null;
  /** True once the holding has at least a year of history, so XIRR is meaningful. */
  annualized: boolean;
  monthChange: number | null; // Δvalue since previous month
  monthChangePct: number | null;
  units: number | null;
  price: number | null;
  monthsTracked: number;
};

export type Portfolio = {
  months: string[]; // ascending
  latestMonth: string | null;
  prevMonth: string | null;
  /** Months shown in net worth charts: from the first month with every holding recorded. */
  series: MonthTotals[];
  /** Every month, including partial ones (e.g. created by a Groww sync with only those funds). */
  allSeries: MonthTotals[];
  holdings: HoldingSummary[];
  totalInvested: number;
  totalValue: number;
  totalGain: number;
  totalGainPct: number | null;
  portfolioXirr: number | null;
  /** Cumulative money-weighted return since the first month (percent). */
  portfolioReturnPct: number | null;
  /** True once there is at least a year between the first and latest month. */
  xirrAnnualized: boolean;
  byClass: { assetClass: AssetClass; value: number; pct: number }[];
  monthChange: number | null;
  monthChangePct: number | null;
  monthContribution: number | null;
  monthMarketGain: number | null;
  /** Market movement over the latest month as a percent of the month before: new money excluded. */
  monthMarketPct: number | null;
  /**
   * Where the XIRR figures come from. "transactions": the engine, from every transaction
   * date. "month-ends": estimated here from monthly values, used while the engine is off.
   */
  returnsSource: "transactions" | "month-ends";
};

export type LiveHolding = {
  price: number;
  priceDate: string | null;
  dayChangePct: number | null;
  value: number; // units × live price
  change: number; // vs the latest snapshot value
  changePct: number | null;
  stale: boolean; // the latest refresh failed; this is the last good price
};

export type LiveView = {
  total: number; // latest snapshot total with live values swapped in
  change: number; // vs latest snapshot total
  changePct: number | null;
  byHolding: Map<number, LiveHolding>;
  covered: number; // holdings with a live value
  linked: number; // holdings with a price source
  coveredValuePct: number; // share of net worth that is live
  errors: { holdingId: number; error: string }[];
  // Latest move: each priced holding's most recent one-day move — stocks/ETFs/gold vs the
  // previous close, mutual funds latest NAV vs the NAV before it — summed. Units × price
  // move only, so new money never counts. Holdings can be on different days (NAVs lag).
  dayChange: number | null;
  dayChangePct: number | null; // vs the whole portfolio before the move
  dayCoveredValue: number;
  dayAsOf: Partial<Record<PriceSource, string>>; // newest price date behind each source's move
};

/**
 * Overlays fetched prices on the latest snapshot. Only holdings that have units
 * recorded in that snapshot and a cached price get a live value; everything
 * else keeps its snapshot value.
 */
export function applyLivePrices(p: Portfolio, cache: Map<number, LivePrice>, linkedIds: Set<number>): LiveView {
  const byHolding = new Map<number, LiveHolding>();
  const errors: { holdingId: number; error: string }[] = [];
  let total = p.totalValue;
  let coveredValue = 0;
  let dayChange = 0;
  let dayCoveredValue = 0;
  const dayAsOf: Partial<Record<PriceSource, string>> = {};

  for (const h of p.holdings) {
    const lp = cache.get(h.id);
    if (!lp) continue;
    // DAILY-04: surface a failed refresh even when an older price is still shown.
    if (lp.error) {
      errors.push({
        holdingId: h.id,
        error: lp.price !== null ? `${lp.error} (showing the last good price${lp.successAt ? ` from ${timeLabel(lp.successAt)}` : ""})` : lp.error,
      });
    }
    if (lp.price === null || h.units === null) continue;
    const value = h.units * lp.price;
    const change = value - h.value;
    // CALC-14: a −100% (or worse) day change is bad feed data — ignore it rather than divide by zero.
    const dayPct = lp.dayChangePct !== null && lp.dayChangePct > -100 && !lp.error ? lp.dayChangePct : null;
    byHolding.set(h.id, {
      price: lp.price,
      priceDate: lp.priceDate,
      dayChangePct: dayPct,
      value,
      change,
      changePct: h.value > 0 ? (change / h.value) * 100 : null,
      stale: !!lp.error,
    });
    total += change;
    coveredValue += value;
    if (dayPct !== null) {
      dayChange += value - value / (1 + dayPct / 100);
      dayCoveredValue += value;
      const asOf = lp.priceDate ?? todayIst();
      if (!dayAsOf[lp.source] || asOf > dayAsOf[lp.source]!) dayAsOf[lp.source] = asOf;
    }
  }

  const change = total - p.totalValue;
  return {
    total,
    change,
    changePct: p.totalValue > 0 ? (change / p.totalValue) * 100 : null,
    byHolding,
    covered: byHolding.size,
    linked: p.holdings.filter((h) => linkedIds.has(h.id)).length,
    coveredValuePct: total > 0 ? (coveredValue / total) * 100 : 0,
    errors,
    dayChange: dayCoveredValue > 0 ? dayChange : null,
    dayChangePct: dayCoveredValue > 0 && total - dayChange > 0 ? (dayChange / (total - dayChange)) * 100 : null,
    dayCoveredValue,
    dayAsOf,
  };
}

const DAY_SOURCE_LABELS: Record<PriceSource, string> = { yahoo: "Stocks", gold_spot: "Gold", mfapi: "Fund NAVs" };

/** "Stocks today · Fund NAVs 24 Sep" — which day each part of the latest move is from. */
export function dayMoveLabel(live: LiveView, today = todayIst()): string {
  const byDate = new Map<string, string[]>();
  for (const src of ["yahoo", "gold_spot", "mfapi"] as const) {
    const d = live.dayAsOf[src];
    if (d) byDate.set(d, [...(byDate.get(d) ?? []), DAY_SOURCE_LABELS[src]]);
  }
  return Array.from(byDate)
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([d, names]) => `${names.join(" & ")} ${d === today ? "today" : dateShort(d)}`)
    .join(" · ");
}

function emptyByClass(): Record<AssetClass, number> {
  return Object.fromEntries(ASSET_CLASSES.map((c) => [c, 0])) as Record<AssetClass, number>;
}

/** Build every derived number the dashboard needs from raw rows. */
export function buildPortfolio(holdings: HoldingMeta[], entries: EntryRow[], { seriesFrom = null }: { seriesFrom?: string | null } = {}): Portfolio {
  const holdingById = new Map(holdings.map((h) => [h.id, h]));

  // DATA-08: the daily ledger only captures active holdings, so the latest month has to
  // agree with it — an archived holding keeps every earlier month (DATA-01) but stops
  // counting towards what you hold now, and its exit is booked as money out, not a loss.
  const newestMonth = entries.reduce<string | null>((m, e) => (m === null || e.month > m ? e.month : m), null);

  // month -> holdingId -> entry (entries for unknown holdings are ignored)
  const grid = new Map<string, Map<number, EntryRow>>();
  for (const e of entries) {
    const meta = holdingById.get(e.holdingId);
    if (!meta) continue;
    if (!meta.isActive && e.month === newestMonth) continue;
    if (!grid.has(e.month)) grid.set(e.month, new Map());
    grid.get(e.month)!.set(e.holdingId, e);
  }
  const months = Array.from(grid.keys()).sort();
  const latestMonth = months.at(-1) ?? null;
  const prevMonth = months.length >= 2 ? months[months.length - 2] : null;

  /**
   * A recorded price only measures the market move while it still reconciles with the
   * recorded value. CALC-24: the month form prefills last month's price, so a value typed
   * by hand leaves a stale price behind — trusting it would book the whole gain as new money.
   */
  const reconciles = (e: EntryRow) => e.price !== null && e.units !== null && e.price > 0 && Math.abs(e.units * e.price - e.value) <= Math.max(1, e.value * 0.005);

  /** Both months priced and self-consistent, so market movement = units held × price move. */
  const priced = (a: EntryRow, b: EntryRow) => reconciles(a) && reconciles(b);

  const series: MonthTotals[] = [];
  for (let i = 0; i < months.length; i++) {
    const rows = grid.get(months[i])!;
    const prevRows = i > 0 ? grid.get(months[i - 1])! : null;
    let invested = 0;
    let value = 0;
    const byClass = emptyByClass();
    for (const e of rows.values()) {
      // CALC-20: a closed position (value 0) isn't held any more, so its cost basis must not
      // stay in "invested" — it would read as a permanent loss of everything put into it.
      if (e.value === 0) continue;
      invested += e.invested;
      value += e.value;
      byClass[holdingById.get(e.holdingId)!.assetClass] += e.value;
    }
    let contribution: number | null = null;
    let marketGain: number | null = null;
    if (prevRows) {
      contribution = 0;
      marketGain = 0;
      for (const [id, e] of rows) {
        const pe = prevRows.get(id);
        if (pe && e.value === 0) {
          // CALC-20: closing a position is money out, not a market loss.
          contribution -= pe.value;
        } else if (pe) {
          // Priced holdings: only the price move is market gain. Units bought, sold or
          // corrected are contribution, even when the cost basis wasn't updated to match.
          if (priced(pe, e)) {
            const gain = pe.units! * (e.price! - pe.price!);
            marketGain += gain;
            contribution += e.value - pe.value - gain;
          } else {
            const dInv = e.invested - pe.invested;
            contribution += dInv;
            marketGain += e.value - pe.value - dInv;
          }
        } else {
          // CALC-05: a newly tracked holding's whole value is new to the portfolio, not market gain.
          contribution += e.value;
        }
      }
      for (const [id, pe] of prevRows) if (!rows.has(id)) contribution -= pe.value; // stopped tracking
    }
    series.push({ month: months[i], invested, value, byClass, contribution, marketGain });
  }

  const latest = series.at(-1);
  const prev = series.at(-2);
  const totalInvested = latest?.invested ?? 0;
  const totalValue = latest?.value ?? 0;
  const totalGain = totalValue - totalInvested;

  // XIRR is "return since tracking began": a holding's first snapshot value is its opening
  // outflow, later months add Δinvested, a month it disappears returns its last value
  // (CALC-04), and the latest value closes the position.
  const portfolioFlows: CashFlow[] = [];
  const holdingSummaries: HoldingSummary[] = [];
  for (const h of holdings) {
    const latestEntry = latestMonth ? grid.get(latestMonth)?.get(h.id) : undefined;
    const flows: CashFlow[] = [];
    let prevEntry: EntryRow | null = null;
    let tracked = 0;
    let firstMonth: string | null = null;
    for (const m of months) {
      const e = grid.get(m)?.get(h.id);
      // CALC-20: a value of 0 means the position is closed — the same thing clearing the row
      // means. Book it as money out at the last recorded value; otherwise the opening
      // outflow is never returned and the whole portfolio's XIRR collapses.
      if (e && e.value === 0 && prevEntry) {
        flows.push({ date: valuationDate(m), amount: prevEntry.value });
        prevEntry = null;
      } else if (e) {
        // CALC-17: money in/out is the value change minus the price move on the units
        // already held, so correcting units never looks like a return.
        const delta = prevEntry === null ? e.value : priced(prevEntry, e) ? e.value - prevEntry.value - prevEntry.units! * (e.price! - prevEntry.price!) : e.invested - prevEntry.invested;
        if (delta !== 0) flows.push({ date: valuationDate(m), amount: -delta });
        prevEntry = e;
        tracked++;
        firstMonth ??= m;
      } else if (prevEntry) {
        flows.push({ date: valuationDate(m), amount: prevEntry.value });
        prevEntry = null;
      }
    }
    if (latestEntry && latestEntry.value > 0) flows.push({ date: valuationDate(latestMonth!), amount: latestEntry.value });
    portfolioFlows.push(...flows);

    if (!latestEntry || latestEntry.value === 0) continue; // not held any more: skip from the current view
    const prevEntryForMonth = prevMonth ? grid.get(prevMonth)?.get(h.id) : undefined;
    const gain = latestEntry.value - latestEntry.invested;
    const rate = tracked >= 2 ? xirr(flows) : null;
    const days = firstMonth ? (valuationDate(latestMonth!).getTime() - valuationDate(firstMonth).getTime()) / DAY_MS : 0;
    // CALC-19: the month column is market movement only — a SIP, a top-up or a withdrawal
    // is new money, exactly as the portfolio-level split treats it.
    const monthMove = !prevEntryForMonth
      ? null
      : priced(prevEntryForMonth, latestEntry)
        ? prevEntryForMonth.units! * (latestEntry.price! - prevEntryForMonth.price!)
        : latestEntry.value - prevEntryForMonth.value - (latestEntry.invested - prevEntryForMonth.invested);
    holdingSummaries.push({
      ...h,
      invested: latestEntry.invested,
      value: latestEntry.value,
      gain,
      gainPct: latestEntry.invested > 0 ? (gain / latestEntry.invested) * 100 : null,
      weightPct: totalValue > 0 ? (latestEntry.value / totalValue) * 100 : 0,
      xirr: rate,
      // CALC-18: below a year, report the money actually made on what was put in.
      // De-annualising XIRR over the calendar window overstates SIPs, top-ups and re-entries.
      returnPct: rate === null ? null : days >= 365 ? periodReturnPct(rate, days) : latestEntry.invested > 0 ? (gain / latestEntry.invested) * 100 : null,
      annualized: days >= 365,
      monthChange: monthMove,
      monthChangePct: monthMove !== null && prevEntryForMonth && prevEntryForMonth.value > 0 ? (monthMove / prevEntryForMonth.value) * 100 : null,
      units: latestEntry.units,
      price: latestEntry.price,
      monthsTracked: tracked,
    });
  }
  holdingSummaries.sort((a, b) => b.value - a.value);

  const byClass = latest
    ? ASSET_CLASSES.map((c) => ({
        assetClass: c,
        value: latest.byClass[c],
        pct: totalValue > 0 ? (latest.byClass[c] / totalValue) * 100 : 0,
      })).filter((r) => r.value > 0)
    : [];

  const portfolioXirr = months.length >= 2 ? xirr(portfolioFlows) : null;
  const trackedDays = months.length >= 2 ? (valuationDate(latestMonth!).getTime() - valuationDate(months[0]).getTime()) / DAY_MS : 0;

  // CALC-22: a percentage needs the same holdings on both sides of the ratio. A zero-cost
  // holding (inherited shares, ESOPs) has value but no cost basis, so counting it only in
  // the numerator turned a flat portfolio into "+550%".
  const costed = holdingSummaries.filter((h) => h.invested > 0);
  const costedInvested = costed.reduce((sum, h) => sum + h.invested, 0);
  const costedGain = costed.reduce((sum, h) => sum + (h.value - h.invested), 0);

  // Partial months before `seriesFrom` (e.g. Groww funds only) would show the rest of the
  // portfolio arriving as one jump. Charts start at the first complete month instead, and
  // that month is a starting point: no contribution or market move against a partial month.
  let chartSeries = seriesFrom ? series.filter((s) => s.month >= seriesFrom) : series;
  if (chartSeries.length === 0) chartSeries = series;
  else if (chartSeries.length < series.length) chartSeries = [{ ...chartSeries[0], contribution: null, marketGain: null }, ...chartSeries.slice(1)];

  return {
    months,
    latestMonth,
    prevMonth,
    series: chartSeries,
    allSeries: series,
    holdings: holdingSummaries,
    totalInvested,
    totalValue,
    totalGain,
    totalGainPct: costedInvested > 0 ? (costedGain / costedInvested) * 100 : null,
    portfolioXirr,
    // CALC-18: annualised XIRR once there's a year of history; before that, the plain
    // return on the money put in (a de-annualised rate flatters an incomplete window).
    portfolioReturnPct:
      portfolioXirr === null ? null : trackedDays >= 365 ? periodReturnPct(portfolioXirr, trackedDays) : totalInvested > 0 ? (totalGain / totalInvested) * 100 : null,
    xirrAnnualized: trackedDays >= 365,
    byClass,
    monthChange: prev ? totalValue - prev.value : null,
    monthChangePct: prev && prev.value > 0 ? ((totalValue - prev.value) / prev.value) * 100 : null,
    monthContribution: latest?.contribution ?? null,
    monthMarketGain: latest?.marketGain ?? null,
    monthMarketPct: prev && prev.value > 0 && latest && latest.marketGain !== null ? (latest.marketGain / prev.value) * 100 : null,
    returnsSource: "month-ends",
  };
}

// ---------- Per-holding history (dossier pages) ----------

export type RollingXirrPoint = { month: string; xirr: number | null };

/**
 * XIRR as it would have read at the end of each month, for ONE holding's entries.
 * Flows mirror buildPortfolio exactly: CALC-17 (money in/out = value change minus the
 * price move on units already held), CALC-20 (value 0 = closed, booked out at the last
 * value), CALC-24 (a recorded price only counts while it reconciles with the value).
 * Pure — no DB access — so it stays testable alongside buildPortfolio.
 */
export function holdingRollingXirr(entries: EntryRow[]): RollingXirrPoint[] {
  const reconciles = (e: EntryRow) => e.price !== null && e.units !== null && e.price > 0 && Math.abs(e.units * e.price - e.value) <= Math.max(1, e.value * 0.005);
  const out: RollingXirrPoint[] = [];
  const flows: CashFlow[] = [];
  let prev: EntryRow | null = null;
  let tracked = 0;
  for (const e of [...entries].sort((a, b) => a.month.localeCompare(b.month))) {
    if (e.value === 0 && prev) {
      flows.push({ date: valuationDate(e.month), amount: prev.value });
      prev = null;
      out.push({ month: e.month, xirr: null });
      continue;
    }
    const delta = prev === null ? e.value : reconciles(prev) && reconciles(e) ? e.value - prev.value - prev.units! * (e.price! - prev.price!) : e.invested - prev.invested;
    if (delta !== 0) flows.push({ date: valuationDate(e.month), amount: -delta });
    prev = e;
    tracked++;
    out.push({ month: e.month, xirr: tracked >= 2 ? xirr([...flows, { date: valuationDate(e.month), amount: e.value }]) : null });
  }
  return out;
}
