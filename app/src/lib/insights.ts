import type { HoldingSummary, LiveView, Portfolio } from "./finance";
import { dayMoveLabel } from "./finance";
import { inrCompact, inrDelta, monthLabel, pct, pctDelta } from "./format";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, type AssetClass, type Settings } from "./types";

export type InsightCategory = "Today" | "Momentum" | "Returns" | "Risk" | "Allocation" | "Liquidity" | "Movers" | "Overlap";
export type Insight = { tone: "good" | "warn" | "neutral"; category: InsightCategory; text: string };

/** A holding valued at live price when available, else at the latest snapshot. */
type Valued = HoldingSummary & { now: number; nowGain: number; nowGainPct: number | null; dayPct: number | null };

// Name patterns that identify products tracking the same thing. Two holdings in
// one bucket are very likely overlapping exposure. `exclude` removes blends that only
// partly share the exposure (CALC-15: a "Large & Midcap" fund isn't a mid-cap fund).
export const OVERLAP_BUCKETS: { key: string; label: string; re: RegExp; exclude?: RegExp }[] = [
  { key: "nifty50", label: "the Nifty 50", re: /nifty\s?50\b|nifty50|sensex|\bn50\b/i, exclude: /next\s?50/i },
  { key: "nifty-next", label: "the Nifty Next 50 / Nifty 100", re: /next\s?50|nifty\s?100\b/i },
  { key: "midcap", label: "mid caps", re: /mid\s?-?cap/i, exclude: /large\s*(&|and|\+)?\s*mid|multi\s?-?cap|flexi\s?-?cap|mid\s*(&|and|\+)\s*small/i },
  { key: "smallcap", label: "small caps", re: /small\s?-?cap/i, exclude: /(mid|large)\s*(&|and|\+)\s*small|multi\s?-?cap|flexi\s?-?cap/i },
  { key: "gold", label: "gold", re: /\bgold\b|\bsgb\b|sovereign gold/i },
  { key: "liquid", label: "liquid / overnight money", re: /\bliquid\b|overnight|money\s?market/i },
];

/** Names that indicate an index fund / ETF rather than an active fund or single stock. */
export const PASSIVE_RE = /nifty|sensex|index|\betf\b|bees\b/i;

export function buildInsights(p: Portfolio, s: Settings, live: LiveView | null): Insight[] {
  const out: Insight[] = [];
  if (p.totalValue <= 0) return out;

  const total = live && live.covered > 0 ? live.total : p.totalValue;
  const vals: Valued[] = p.holdings.map((h) => {
    const lv = live?.byHolding.get(h.id);
    const now = lv?.value ?? h.value;
    const nowGain = now - h.invested;
    return {
      ...h,
      now,
      nowGain,
      nowGainPct: h.invested > 0 ? (nowGain / h.invested) * 100 : null,
      dayPct: lv?.dayChangePct ?? null,
    };
  });
  const nonCash = vals.filter((h) => h.assetClass !== "cash");
  const byName = (list: Valued[]) => list.map((h) => h.name);
  const share = (v: number) => (total > 0 ? (v / total) * 100 : 0);

  // CALC-16: allocation on the same (live) basis as every other number on the page.
  const byClass = ASSET_CLASSES.map((c: AssetClass) => {
    const value = vals.filter((h) => h.assetClass === c).reduce((sum, h) => sum + h.now, 0);
    return { assetClass: c, value, pct: share(value) };
  }).filter((r) => r.value > 0);

  // ---- Latest move (stocks / ETFs / gold vs previous close, funds latest NAV vs previous) ----
  if (live && live.dayChange !== null && live.dayCoveredValue > 0) {
    const movers = vals.filter((h) => h.dayPct !== null);
    const best = movers.reduce((a, b) => (b.dayPct! > a.dayPct! ? b : a));
    const worst = movers.reduce((a, b) => (b.dayPct! < a.dayPct! ? b : a));
    out.push({
      tone: live.dayChange > 0 ? "good" : live.dayChange < 0 ? "warn" : "neutral",
      category: "Today",
      text: `Latest move (${dayMoveLabel(live)}): ${inrDelta(live.dayChange)} (${pctDelta(live.dayChangePct ?? 0)})${
        movers.length > 1 && best.id !== worst.id ? ` — led by ${best.name} (${pctDelta(best.dayPct!)}), dragged by ${worst.name} (${pctDelta(worst.dayPct!)})` : ""
      }.`,
    });
  }

  // ---- Since the last synced month ----
  if (live && live.covered > 0 && p.latestMonth && Math.abs(live.change) >= Math.max(500, total * 0.001)) {
    out.push({
      tone: live.change > 0 ? "good" : "warn",
      category: "Momentum",
      text: `On live prices the portfolio is ${inrDelta(live.change)} (${pctDelta(live.changePct ?? 0)}) versus your last synced month.`,
    });
  }

  // ---- Month over month ----
  if (p.monthChange !== null && p.monthContribution !== null && p.monthMarketGain !== null) {
    const parts: string[] = [];
    if (Math.round(p.monthContribution) !== 0) parts.push(`${inrDelta(p.monthContribution)} from new money`);
    if (Math.round(p.monthMarketGain) !== 0) parts.push(`${inrDelta(p.monthMarketGain)} from market movement`);
    out.push({
      tone: p.monthMarketGain > 0 ? "good" : p.monthMarketGain < 0 ? "warn" : "neutral",
      category: "Momentum",
      // CALC-23: name the months — "last month" contradicted the tile above, which labels
      // the same number "Aug 2026 → Sep 2026".
      text: `Net worth moved ${inrDelta(p.monthChange)} (${pctDelta(p.monthChangePct ?? 0)}) from ${monthLabel(p.prevMonth!)} to ${monthLabel(p.latestMonth!)}${
        parts.length ? ` — ${parts.join(", ")}` : ""
      }.`,
    });
  }

  // ---- Returns ----
  const totalGainNow = total - p.totalInvested;
  if (p.portfolioXirr !== null && p.portfolioReturnPct !== null) {
    const r = p.portfolioXirr * 100;
    // CALC-06: annualising a few months of data exaggerates wildly — show the actual return until there's a year.
    out.push(
      p.xirrAnnualized
        ? {
            tone: r >= 10 ? "good" : r >= 0 ? "neutral" : "warn",
            category: "Returns",
            text: `Since you started tracking, the whole portfolio has returned ${pct(r)} a year (XIRR). Lifetime gain is ${inrCompact(totalGainNow)} on ${inrCompact(p.totalInvested)} invested.`,
          }
        : {
            tone: p.portfolioReturnPct > 0 ? "good" : p.portfolioReturnPct < 0 ? "warn" : "neutral",
            category: "Returns",
            text: `Since you started tracking in ${monthLabel(p.months[0])}, the portfolio is ${pctDelta(p.portfolioReturnPct)} on the ${inrCompact(p.totalInvested)} you've put in. An annualised XIRR appears once there's a year of history.`,
          },
    );
  } else if (p.totalInvested > 0) {
    const gp = (totalGainNow / p.totalInvested) * 100;
    out.push({
      tone: Math.abs(gp) < 2 ? "neutral" : gp > 0 ? "good" : "warn",
      category: "Returns",
      text: `You're ${inrDelta(totalGainNow)} (${pctDelta(gp)}) ${totalGainNow >= 0 ? "above" : "below"} cost overall${
        Math.abs(gp) < 2 ? " — essentially at par, so it's too early to read anything into returns" : ""
      }. Returns since tracking unlock once there are two months of history.`,
    });
  }

  // ---- Concentration ----
  const ranked = [...nonCash].sort((a, b) => b.now - a.now);
  const top = ranked[0];
  if (top && ranked.length > 1 && share(top.now) >= 20) {
    out.push({
      tone: share(top.now) >= 30 ? "warn" : "neutral",
      category: "Risk",
      text: `${top.name} is ${pct(share(top.now))} of your net worth — your single largest bet. Anything above ~20% in one ${
        top.type === "stock" ? "stock" : "fund"
      } means its moves dominate your month.`,
    });
  }
  const top3 = ranked.slice(0, 3).reduce((sum, h) => sum + h.now, 0);
  if (ranked.length >= 5 && share(top3) >= 60) {
    const cash = vals.filter((h) => h.assetClass === "cash").reduce((sum, h) => sum + h.now, 0);
    out.push({
      tone: "neutral",
      category: "Risk",
      text: `Your top three positions (${byName(ranked.slice(0, 3)).join(", ")}) are ${pct(share(top3), 0)} of the portfolio; the other ${ranked.length - 3} together are ${pct(
        100 - share(top3) - share(cash),
        0,
      )}.`,
    });
  }

  // ---- Fragmentation ----
  const tiny = nonCash.filter((h) => share(h.now) < 3);
  if (nonCash.length >= 10 && tiny.length >= Math.ceil(nonCash.length / 2)) {
    out.push({
      tone: "neutral",
      category: "Risk",
      text: `${nonCash.length} positions, ${tiny.length} of them under 3% each (≈${inrCompact(tiny.reduce((sum, h) => sum + h.now, 0) / tiny.length)} average). Positions that small can't move the needle but still need tracking — consider consolidating.`,
    });
  }

  // ---- Overlap ----
  let overlapCount = 0;
  for (const b of OVERLAP_BUCKETS) {
    const members = nonCash.filter((h) => b.re.test(h.name) && !b.exclude?.test(h.name));
    if (members.length >= 2 && overlapCount < 2) {
      overlapCount++;
      const v = members.reduce((sum, h) => sum + h.now, 0);
      out.push({
        tone: "neutral",
        category: "Overlap",
        text: `${byName(members).join(" and ")} ${members.length === 2 ? "both" : "all"} track ${b.label} (${inrCompact(v)} combined). Holding several products for the same exposure adds cost and clutter without adding diversification — one is usually enough.`,
      });
    }
  }

  // ---- Direct stocks vs funds, passive share ----
  const equity = vals.filter((h) => h.assetClass === "equity");
  const equityValue = equity.reduce((sum, h) => sum + h.now, 0);
  if (equityValue > 0) {
    const stocks = equity.filter((h) => h.type === "stock" && !PASSIVE_RE.test(h.name));
    const stockValue = stocks.reduce((sum, h) => sum + h.now, 0);
    const stockShare = (stockValue / equityValue) * 100;
    if (stockShare >= 35) {
      out.push({
        tone: stockShare >= 50 ? "warn" : "neutral",
        category: "Risk",
        text: `Direct stocks are ${pct(stockShare, 0)} of your equity (${inrCompact(stockValue)} across ${stocks.length} name${stocks.length === 1 ? "" : "s"}). Single companies swing far more than diversified funds — size them deliberately.`,
      });
    }
    const passive = equity.filter((h) => PASSIVE_RE.test(h.name));
    const passiveValue = passive.reduce((sum, h) => sum + h.now, 0);
    if (passiveValue > 0) {
      out.push({
        tone: "neutral",
        category: "Allocation",
        text: `${pct((passiveValue / equityValue) * 100, 0)} of your equity is in low-cost index products (${byName(passive).join(", ")}); the rest is actively managed or single stocks.`,
      });
    }
  }

  // ---- Allocation vs targets, or no targets yet ----
  const hasTargets = Object.keys(s.targets).length > 0;
  if (hasTargets) {
    // CALC-21: walk the classes that have a target, not only the ones already held — a
    // class you hold none of is exactly the gap a target exists to surface.
    for (const assetClass of ASSET_CLASSES) {
      const target = s.targets[assetClass];
      if (target === undefined) continue;
      const held = byClass.find((r) => r.assetClass === assetClass)?.pct ?? 0;
      const drift = held - target;
      if (Math.abs(drift) >= 5) {
        out.push({
          tone: "warn",
          category: "Allocation",
          text:
            held === 0
              ? `You hold no ${ASSET_CLASS_LABELS[assetClass].toLowerCase()} against a ${pct(target, 0)} target. Direct new money toward it to rebalance.`
              : `${ASSET_CLASS_LABELS[assetClass]} is ${pct(held)} vs a ${pct(target, 0)} target (${drift > 0 ? "over" : "under"} by ${pct(
                  Math.abs(drift),
                )}). Direct new money ${drift > 0 ? "away from" : "toward"} it to rebalance.`,
        });
      }
    }
  } else {
    const mix = byClass
      .filter((r) => r.pct >= 1)
      .map((r) => `${ASSET_CLASS_LABELS[r.assetClass].toLowerCase()} ${pct(r.pct, 0)}`)
      .join(" · ");
    out.push({
      tone: "neutral",
      category: "Allocation",
      text: `Current mix: ${mix}. Set a target allocation in Settings and PeaK will flag drift each month and tell you where new money should go.`,
    });
  }

  // ---- Liquidity ----
  const cash = vals.filter((h) => h.assetClass === "cash").reduce((sum, h) => sum + h.now, 0);
  if (s.monthlyExpenses && s.monthlyExpenses > 0) {
    const months = cash / s.monthlyExpenses;
    const buffer = 6 * s.monthlyExpenses;
    if (months >= 9 && cash - buffer > 25000) {
      const idle = cash - buffer;
      out.push({
        tone: "neutral",
        category: "Liquidity",
        text: `Cash covers ${months.toFixed(1)} months of expenses. ${inrCompact(idle)} beyond a 6-month buffer is idle — in a liquid or short-duration debt fund at ~6.5% that's ≈${inrCompact(
          idle * 0.065,
        )} a year you're leaving on the table.`,
      });
    } else {
      out.push({
        tone: months >= 6 ? "good" : months >= 3 ? "neutral" : "warn",
        category: "Liquidity",
        text: `Cash covers ${months.toFixed(1)} months of expenses${months < 6 ? " — most planners suggest keeping 6 months liquid." : "."}`,
      });
    }
  } else if (share(cash) > 25) {
    out.push({
      tone: "neutral",
      category: "Liquidity",
      text: `${pct(share(cash))} of your net worth is sitting in cash. Set your monthly expenses in Settings to see how many months that covers.`,
    });
  }

  // ---- Movers since purchase (when there's no month-over-month yet) ----
  const withGain = nonCash.filter((h) => h.nowGainPct !== null && h.invested > 0);
  if (p.monthChange === null && withGain.length >= 2) {
    const best = withGain.reduce((a, b) => (b.nowGainPct! > a.nowGainPct! ? b : a));
    const worst = withGain.reduce((a, b) => (b.nowGainPct! < a.nowGainPct! ? b : a));
    if (best.id !== worst.id && (Math.abs(best.nowGainPct!) >= 1 || Math.abs(worst.nowGainPct!) >= 1)) {
      out.push({
        tone: "neutral",
        category: "Movers",
        text: `Since purchase: ${best.name} is your best performer (${pctDelta(best.nowGainPct!)}, ${inrDelta(best.nowGain)}); ${worst.name} is the laggard (${pctDelta(
          worst.nowGainPct!,
        )}, ${inrDelta(worst.nowGain)}).`,
      });
    }
  } else if (p.monthChange !== null) {
    const movers = nonCash.filter((h) => h.monthChangePct !== null);
    if (movers.length >= 2) {
      const best = movers.reduce((a, b) => (b.monthChangePct! > a.monthChangePct! ? b : a));
      const worst = movers.reduce((a, b) => (b.monthChangePct! < a.monthChangePct! ? b : a));
      if (best.id !== worst.id) {
        out.push({
          tone: "neutral",
          category: "Movers",
          text: `Best mover last month: ${best.name} (${pctDelta(best.monthChangePct!)}). Weakest: ${worst.name} (${pctDelta(worst.monthChangePct!)}).`,
        });
      }
    }
  }

  // ---- Below cost ----
  const losers = withGain.filter((h) => h.nowGain < 0).sort((a, b) => a.nowGainPct! - b.nowGainPct!);
  if (losers.length > 0) {
    const lost = losers.reduce((sum, h) => sum + h.nowGain, 0);
    out.push({
      tone: "neutral",
      category: "Movers",
      text: `${losers.length} holding${losers.length > 1 ? "s are" : " is"} below cost (${inrDelta(lost)} in total): ${losers
        .slice(0, 3)
        .map((h) => `${h.name} ${pctDelta(h.nowGainPct!)}`)
        .join(", ")}${losers.length > 3 ? "…" : ""}.`,
    });
  }

  // ---- Class-level notes ----
  const gold = byClass.find((r) => r.assetClass === "gold");
  if (gold && gold.pct > 15) {
    out.push({ tone: "neutral", category: "Allocation", text: `Gold is ${pct(gold.pct)} of the portfolio — above the 5–10% most allocators use as a hedge.` });
  }
  const eq = byClass.find((r) => r.assetClass === "equity");
  if (eq && !hasTargets && eq.pct > 80) {
    out.push({ tone: "neutral", category: "Risk", text: `Equity is ${pct(eq.pct)} of the portfolio — expect ±5–10% swings in a bad month.` });
  }

  return out.slice(0, 10);
}
