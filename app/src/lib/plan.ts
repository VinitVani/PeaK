import type { DailyPoint } from "./daily";
import type { MonthTotals } from "./finance";
import type { AssetClass, Settings } from "./types";
import { ASSET_CLASSES } from "./types";

/**
 * Planning-desk math: return estimates, the goal projection, the what-if rebalancer
 * and the index counterfactual. Everything here is PURE — no DB, no request state —
 * so the same functions run on the server for first paint and in the client for the
 * interactive rebalancer. House rules live in PLAN_RULES, nowhere else.
 */

export const PLAN_RULES = {
  /** Own-history return estimates need this many monthly observations. */
  minMonthsForOwnReturns: 6,
  /** Fallback assumptions when history is short (long-run INR balanced-portfolio-ish). */
  defaultAnnualReturnPct: 10,
  defaultAnnualVolPct: 12,
  /** Projection horizon cap. */
  maxYears: 20,
  /** Monte-Carlo paths for the fan (deterministic seed — same inputs, same fan). */
  fanPaths: 500,
  /** Rebalance moves below this many rupees are noise, not actions. */
  rebalanceFloor: 500,
  /** Counterfactual needs at least this many benchmark-covered days. */
  minCounterfactualDays: 8,
} as const;

// ---------- Return estimates ----------

export type ReturnEstimate = {
  annualReturnPct: number;
  annualVolPct: number;
  /** "history" = derived from this portfolio's own monthly market moves. */
  source: "history" | "default";
  months: number;
};

/** Annualized return/volatility from the portfolio's own monthly market moves. */
export function estimateReturns(series: MonthTotals[]): ReturnEstimate {
  const rets: number[] = [];
  for (let i = 1; i < series.length; i++) {
    const prev = series[i - 1].value;
    const g = series[i].marketGain;
    if (prev > 0 && g !== null) rets.push(g / prev);
  }
  if (rets.length < PLAN_RULES.minMonthsForOwnReturns) {
    return { annualReturnPct: PLAN_RULES.defaultAnnualReturnPct, annualVolPct: PLAN_RULES.defaultAnnualVolPct, source: "default", months: rets.length };
  }
  const mean = rets.reduce((t, r) => t + r, 0) / rets.length;
  const varc = rets.reduce((t, r) => t + (r - mean) ** 2, 0) / (rets.length - 1);
  const annualReturnPct = (Math.pow(1 + mean, 12) - 1) * 100;
  const annualVolPct = Math.sqrt(varc) * Math.sqrt(12) * 100;
  return { annualReturnPct, annualVolPct, source: "history", months: rets.length };
}

// ---------- Goal projection ----------

export type GoalFanPoint = { monthIndex: number; p10: number; p50: number; p90: number };
export type GoalProjection = {
  points: GoalFanPoint[];
  /** Months until the target is first reached on each percentile path; null = not within horizon. */
  reach: { p10: number | null; p50: number | null; p90: number | null };
  assumptions: ReturnEstimate & { monthly: number; startValue: number };
};

/** Deterministic PRNG so the fan is stable across renders (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal via Box–Muller. */
function gaussians(rand: () => number) {
  return () => {
    const u = Math.max(rand(), 1e-12);
    const v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
}

/**
 * Monte-Carlo fan for the goal: monthly lognormal returns from the estimate, fixed
 * monthly contribution, per-month 10/50/90th percentiles. A projection of YOUR OWN
 * history's statistics — a range, never a promise; the UI must label it that way.
 */
export function projectGoal(opts: { startValue: number; monthly: number; estimate: ReturnEstimate; targetAmount: number; maxMonths?: number }): GoalProjection {
  const { startValue, monthly, estimate, targetAmount } = opts;
  const months = Math.min(opts.maxMonths ?? PLAN_RULES.maxYears * 12, PLAN_RULES.maxYears * 12);
  const sigma = estimate.annualVolPct / 100 / Math.sqrt(12);
  const mu = Math.log(1 + estimate.annualReturnPct / 100) / 12 - (sigma * sigma) / 2;

  const paths = PLAN_RULES.fanPaths;
  // Seed from the inputs so the same question always draws the same fan.
  const seed = Math.floor(startValue + monthly * 7 + targetAmount * 3 + estimate.annualReturnPct * 1000 + estimate.annualVolPct * 100) || 1;
  const rand = gaussians(rng(seed));

  const values = new Float64Array(paths).fill(startValue);
  const points: GoalFanPoint[] = [{ monthIndex: 0, p10: startValue, p50: startValue, p90: startValue }];
  const reach: { p10: number | null; p50: number | null; p90: number | null } = { p10: null, p50: null, p90: null };

  const scratch = new Float64Array(paths);
  for (let m = 1; m <= months; m++) {
    for (let i = 0; i < paths; i++) {
      values[i] = values[i] * Math.exp(mu + sigma * rand()) + monthly;
    }
    scratch.set(values);
    scratch.sort();
    const q = (p: number) => scratch[Math.min(paths - 1, Math.floor(p * paths))];
    const pt = { monthIndex: m, p10: q(0.1), p50: q(0.5), p90: q(0.9) };
    points.push(pt);
    if (reach.p10 === null && pt.p10 >= targetAmount) reach.p10 = m;
    if (reach.p50 === null && pt.p50 >= targetAmount) reach.p50 = m;
    if (reach.p90 === null && pt.p90 >= targetAmount) reach.p90 = m;
    // Stop a year past the median hit so the chart doesn't trail on forever.
    if (reach.p50 !== null && m >= reach.p50 + 12 && m >= 24) break;
  }
  return { points, reach, assumptions: { ...estimate, monthly, startValue } };
}

// ---------- What-if rebalancer ----------

export type ClassPosition = { assetClass: AssetClass; value: number };
export type RebalanceMove = { from: AssetClass | "new-money"; to: AssetClass; amount: number };
export type RebalancePlan = {
  moves: RebalanceMove[];
  /** Value per class after applying the moves (including any new money). */
  after: ClassPosition[];
  /** Sum of |actual − target| in percentage points, before and after. */
  driftBefore: number;
  driftAfter: number;
  total: number;
  totalAfter: number;
};

/**
 * Deploys `newMoney` (can be 0) and, when `allowSelling`, shifts between classes to
 * close target gaps, biggest gap first. Targets are Settings.targets (percent); classes
 * without a target keep their current rupees and stay out of the arithmetic.
 */
export function buildRebalancePlan(positions: ClassPosition[], targets: Settings["targets"], newMoney: number, allowSelling: boolean): RebalancePlan {
  const total = positions.reduce((t, p) => t + p.value, 0);
  const totalAfter = total + newMoney;
  const targeted = ASSET_CLASSES.filter((c) => (targets[c] ?? 0) > 0);
  const valueOf = (c: AssetClass) => positions.find((p) => p.assetClass === c)?.value ?? 0;
  const untargetedValue = positions.filter((p) => !targeted.includes(p.assetClass)).reduce((t, p) => t + p.value, 0);
  const targetSum = targeted.reduce((t, c) => t + (targets[c] ?? 0), 0) || 1;
  // Targets apply to the targeted pool; untargeted rupees are left where they are.
  const pool = totalAfter - untargetedValue;

  const desired = new Map<AssetClass, number>(targeted.map((c) => [c, (pool * (targets[c] ?? 0)) / targetSum]));
  const gaps = targeted
    .map((c) => ({ c, gap: (desired.get(c) ?? 0) - valueOf(c) }))
    .sort((a, b) => b.gap - a.gap);

  const moves: RebalanceMove[] = [];
  const applied = new Map<AssetClass, number>(ASSET_CLASSES.map((c) => [c, valueOf(c)]));

  // 1) New money goes to the biggest shortfalls first.
  let cash = newMoney;
  for (const { c, gap } of gaps) {
    if (cash <= 0) break;
    const need = Math.max(0, gap);
    const amt = Math.min(cash, need);
    if (amt >= PLAN_RULES.rebalanceFloor) {
      moves.push({ from: "new-money", to: c, amount: amt });
      applied.set(c, (applied.get(c) ?? 0) + amt);
      cash -= amt;
    }
  }
  if (cash > PLAN_RULES.rebalanceFloor && gaps.length > 0) {
    // Everything on target: spread leftovers proportionally to targets.
    for (const c of targeted) {
      const amt = (cash * (targets[c] ?? 0)) / targetSum;
      if (amt >= PLAN_RULES.rebalanceFloor) {
        moves.push({ from: "new-money", to: c, amount: amt });
        applied.set(c, (applied.get(c) ?? 0) + amt);
      }
    }
  }

  // 2) Optional selling: move from overweight to remaining underweight, biggest first.
  if (allowSelling) {
    const over = targeted.map((c) => ({ c, excess: (applied.get(c) ?? 0) - (desired.get(c) ?? 0) })).filter((x) => x.excess > PLAN_RULES.rebalanceFloor).sort((a, b) => b.excess - a.excess);
    const under = targeted.map((c) => ({ c, need: (desired.get(c) ?? 0) - (applied.get(c) ?? 0) })).filter((x) => x.need > PLAN_RULES.rebalanceFloor).sort((a, b) => b.need - a.need);
    for (const u of under) {
      for (const o of over) {
        if (u.need <= PLAN_RULES.rebalanceFloor || o.excess <= PLAN_RULES.rebalanceFloor) continue;
        const amt = Math.min(u.need, o.excess);
        moves.push({ from: o.c, to: u.c, amount: amt });
        applied.set(u.c, (applied.get(u.c) ?? 0) + amt);
        applied.set(o.c, (applied.get(o.c) ?? 0) - amt);
        u.need -= amt;
        o.excess -= amt;
      }
    }
  }

  const after: ClassPosition[] = ASSET_CLASSES.map((c) => ({ assetClass: c, value: applied.get(c) ?? 0 })).filter((p) => p.value > 0.5);
  // Drift in percentage points against the whole portfolio, matching Portfolio's allocation bars.
  const driftAgainstWhole = (vals: (c: AssetClass) => number, tot: number) =>
    targeted.reduce((t, c) => t + Math.abs((tot > 0 ? (vals(c) / tot) * 100 : 0) - (targets[c] ?? 0)), 0);
  return {
    moves,
    after,
    driftBefore: driftAgainstWhole(valueOf, total),
    driftAfter: driftAgainstWhole((c) => applied.get(c) ?? 0, totalAfter),
    total,
    totalAfter,
  };
}

// ---------- Index counterfactual ----------

export type CounterfactualPoint = { date: string; actual: number; index: number };
export type Counterfactual = {
  points: CounterfactualPoint[];
  from: string;
  to: string;
  /** New money that entered during the window (credited to both sides identically). */
  flows: number;
  actualEnd: number;
  indexEnd: number;
  /** actualEnd − indexEnd: what your choices earned vs the index, in rupees. */
  edge: number;
};

/**
 * "If every rupee had tracked the index instead": starts both portfolios at the same
 * value on the first benchmark-covered day, applies each day's real flows to both, and
 * grows the counterfactual by the benchmark's daily ratio. Same flows in, same window —
 * the only difference is where the money sat.
 */
export function counterfactual(series: DailyPoint[], bench: Map<string, number>): Counterfactual | null {
  const covered = series.filter((s) => bench.has(s.date));
  if (covered.length < PLAN_RULES.minCounterfactualDays) return null;
  const points: CounterfactualPoint[] = [];
  let cf = covered[0].total;
  let flows = 0;
  let prevBench: number | null = null;
  let prevDate: string | null = null;
  for (const s of series) {
    const b = bench.get(s.date);
    if (b === undefined) continue;
    if (prevBench !== null && prevDate !== null && s.date > prevDate) {
      cf = cf * (b / prevBench) + s.flow;
      flows += s.flow;
    }
    points.push({ date: s.date, actual: s.total, index: cf });
    prevBench = b;
    prevDate = s.date;
  }
  const last = points[points.length - 1];
  return { points, from: points[0].date, to: last.date, flows, actualEnd: last.actual, indexEnd: last.index, edge: last.actual - last.index };
}
