import type { AssetClass, Settings } from "./types";
import { ASSET_CLASSES } from "./types";

/**
 * The what-if rebalancer. PURE: no DB, no request state, so the same function runs on the
 * server for first paint and in the browser as the sliders move.
 */

export const PLAN_RULES = {
  /** Rebalance moves below this many rupees are noise, not actions. */
  rebalanceFloor: 500,
} as const;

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
