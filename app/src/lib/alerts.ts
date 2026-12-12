import type { PricePeak } from "./daily";
import type { HoldingSummary, LiveView } from "./finance";
import { addDaysIso, currentMonth, dateShort, inr, inrCompact, inrPrecise, monthLabel, ordinal, pct, pctDelta } from "./format";
import type { LivePrice } from "./types";

export type Alert = { tone: "warn" | "good" | "neutral"; title: string; body: string; href?: string };

/** A holding's latest market move; `when` is ready to print ("today", "on 24 Sep", "since 12 Sep"). */
export type HoldingMove = { holdingId: number; name: string; change: number; changePct: number | null; when: string };

/**
 * House rules for holding alerts. What matters is rupees, not percent: a 2% dip in a ₹5L
 * fund outweighs a 50% drop in a ₹2,000 stock. A holding is only raised when the money at
 * stake clears the floor, and holding alerts are ranked by that amount.
 */
export const ALERT_RULES = { floorPct: 0.2, minFloor: 1_000, drawdownPct: 5, lossVsCostPct: 5 } as const;

export const alertFloor = (netWorth: number) => Math.max(ALERT_RULES.minFloor, (netWorth * ALERT_RULES.floorPct) / 100);

export type SipRow = { id: number; name: string; sipAmount: number | null; sipDay: number | null };

export type AlertInputs = {
  today: string; // YYYY-MM-DD IST
  latestMonth: string | null;
  holdings: HoldingSummary[];
  live: LiveView | null;
  moves: HoldingMove[]; // each holding's latest one-day market move (new money excluded)
  netWorth: number;
  peaks: Map<number, PricePeak>;
  sips: SipRow[];
  cache: Map<number, LivePrice>;
  seriesHigh: { total: number; date: string } | null;
  latestTotal: number | null;
};

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

export function nextSipDate(today: string, day: number): string {
  const [y, m, d] = today.split("-").map(Number);
  const inThisMonth = new Date(Date.UTC(y, m - 1, Math.min(day, 28)));
  const next = day >= d ? inThisMonth : new Date(Date.UTC(y, m, Math.min(day, 28)));
  return next.toISOString().slice(0, 10);
}

/** Things worth a glance today, most urgent first. */
export function buildAlerts(i: AlertInputs): Alert[] {
  const warn: Alert[] = [];
  const good: Alert[] = [];
  const neutral: Alert[] = [];
  const dayOfMonth = Number(i.today.slice(8, 10));
  const thisMonth = currentMonth();

  // Groww sync cadence: figures run to the last synced month.
  if (i.latestMonth && i.latestMonth < thisMonth) {
    const prevMonth = addDaysIso(`${thisMonth}-01`, -1).slice(0, 7);
    if (i.latestMonth < prevMonth) {
      warn.push({ tone: "warn", title: "Sync from Groww", body: `Your figures run to ${monthLabel(i.latestMonth)}. Download fresh Groww reports and sync so history and XIRR stay accurate.`, href: "/portfolio?sync=preview#groww-sync" });
    } else if (dayOfMonth >= 25) {
      neutral.push({ tone: "neutral", title: "Month-end sync coming up", body: `Download fresh Groww reports near month end and sync to record ${monthLabel(thisMonth)}.`, href: "/portfolio?sync=preview#groww-sync" });
    }
  }

  // Stale prices (DAILY-04: judged by the last *successful* refresh).
  if (i.cache.size > 0) {
    let newest: string | null = null;
    for (const p of i.cache.values()) if (p.successAt && (!newest || p.successAt > newest)) newest = p.successAt;
    const failing = Array.from(i.cache.values()).filter((p) => p.error).length;
    if (!newest) {
      warn.push({ tone: "warn", title: "Prices couldn't be fetched", body: `None of your linked holdings has a live price yet. Check the tickers on the Portfolio page or refresh again.` });
    } else {
      const ageH = (Date.now() - new Date(newest).getTime()) / 3600000;
      if (ageH > 36) {
        const days = Math.max(1, Math.round(ageH / 24)); // FMT-04
        warn.push({ tone: "warn", title: "Prices are stale", body: `The last successful refresh was ${days} day${days === 1 ? "" : "s"} ago. Refresh to bring today's values up to date.` });
      } else if (failing > 0) {
        warn.push({ tone: "warn", title: `${failing} price${failing === 1 ? "" : "s"} failed to refresh`, body: `Those holdings are showing their last good price. See the Overview for details.`, href: "/portfolio" });
      }
    }
  }

  // SIPs in the next 7 days.
  const due = i.sips
    .filter((s) => s.sipAmount && s.sipDay)
    .map((s) => ({ ...s, date: nextSipDate(i.today, s.sipDay!) }))
    .map((s) => ({ ...s, inDays: daysBetween(i.today, s.date) }))
    .filter((s) => s.inDays >= 0 && s.inDays <= 7)
    .sort((a, b) => a.inDays - b.inDays);
  if (due.length > 0) {
    const total = due.reduce((s, x) => s + (x.sipAmount ?? 0), 0);
    neutral.push({
      tone: "neutral",
      title:
        due.length === 1
          ? `SIP ${inr(due[0].sipAmount!)} → ${due[0].name} ${due[0].inDays === 0 ? "today" : due[0].inDays === 1 ? "tomorrow" : `in ${due[0].inDays} days`}`
          : `${due.length} SIPs (${inrCompact(total)}) in the next week`,
      body: due.map((s) => `${s.name} ${inr(s.sipAmount!)} on the ${ordinal(s.sipDay!)}`).join(" · ") + ". Keep the bank balance ready.", // FMT-03
      href: "/portfolio",
    });
  }

  // ---- Holding alerts, ranked by money at stake ----
  const floor = alertFloor(i.netWorth);
  type Hit = { holdingId: number; impact: number; alert: Alert; short: string };
  const hits: Hit[] = [];
  const byId = new Map(i.holdings.map((h) => [h.id, h]));
  const nowValue = (h: HoldingSummary) => i.live?.byHolding.get(h.id)?.value ?? h.value;

  // Latest one-day moves (funds by their NAV date).
  for (const m of i.moves) {
    if (Math.abs(m.change) < floor) continue;
    const up = m.change > 0;
    const pctText = m.changePct === null ? "" : ` ${pct(Math.abs(m.changePct))}`;
    hits.push({
      holdingId: m.holdingId,
      impact: Math.abs(m.change),
      short: `${up ? "up" : "down"}${pctText} ${m.when}`,
      alert: {
        tone: up ? "good" : "warn",
        title: `${m.name} ${up ? "gained" : "lost"} ${inr(Math.abs(m.change))} ${m.when}`,
        body: `${m.changePct === null ? "" : `${pctDelta(m.changePct)} on a ${inrCompact(Math.abs(m.change / (m.changePct / 100)))} holding. `}${
          up ? "A single day is noise; don't chase it." : "One day is usually market-wide noise — check whether the index fell too before acting."
        }`,
      },
    });
  }

  // Drawdowns from the 90-day peak price (CALC-03), in rupees.
  for (const [id, p] of i.peaks) {
    const h = byId.get(id);
    if (!h || p.peakPrice <= 0) continue;
    const dd = (p.peakPrice - p.latestPrice) / p.peakPrice;
    const lost = (nowValue(h) * dd) / (1 - dd); // value at the peak − value now
    if (dd * 100 < ALERT_RULES.drawdownPct || lost < floor) continue;
    hits.push({
      holdingId: id,
      impact: lost,
      short: `${pct(dd * 100, 0)} below its 90-day high`,
      alert: {
        tone: "warn",
        title: `${h.name} is ${inr(lost)} below its 90-day high (−${pct(dd * 100, 0)})`,
        body: `Price peaked at ${inrPrecise(p.peakPrice)} on ${dateShort(p.peakDate)}; now ${inrPrecise(p.latestPrice)}. If the thesis hasn't changed, drawdowns are when SIPs buy cheaper.`, // FMT-07
      },
    });
  }

  // Losses vs cost (live), in rupees.
  for (const h of i.holdings) {
    if (h.assetClass === "cash" || h.invested <= 0) continue;
    const loss = h.invested - nowValue(h);
    if ((loss / h.invested) * 100 < ALERT_RULES.lossVsCostPct || loss < floor) continue;
    hits.push({
      holdingId: h.id,
      impact: loss,
      short: `${pctDelta((-loss / h.invested) * 100)} vs cost`,
      alert: {
        tone: "warn",
        title: `${h.name} is ${inr(loss)} below what you invested (${pctDelta((-loss / h.invested) * 100)})`,
        body: `${inr(h.invested)} in, ${inr(nowValue(h))} now. Decide deliberately: average down, hold, or harvest the loss against gains elsewhere.`,
        href: `/holdings/${h.id}`,
      },
    });
  }

  // One alert per holding — its biggest — with the other signals folded into the body.
  const byHolding = new Map<number, Hit[]>();
  for (const hit of hits) byHolding.set(hit.holdingId, [...(byHolding.get(hit.holdingId) ?? []), hit]);
  const ranked = Array.from(byHolding.values())
    .map((list) => {
      list.sort((a, b) => b.impact - a.impact);
      const [top, ...rest] = list;
      return { ...top, alert: rest.length ? { ...top.alert, body: `${top.alert.body} Also ${rest.map((r) => r.short).join("; ")}.` } : top.alert };
    })
    .sort((a, b) => b.impact - a.impact);
  const holdingAlerts = ranked.map((r) => r.alert); // biggest rupee change first, gains and losses alike

  // Net-worth high.
  if (i.seriesHigh && i.latestTotal !== null && i.latestTotal >= i.seriesHigh.total && i.seriesHigh.date === i.today) {
    good.push({ tone: "good", title: "New 90-day high for your net worth", body: `${inr(i.latestTotal)} today — the highest in the last three months.` });
  }

  // Strictly by money: holding alerts from the biggest rupee change to the smallest, then the
  // alerts that carry no amount of change (overdue update, stale prices, SIPs, milestones).
  return [...holdingAlerts, ...warn, ...good, ...neutral].slice(0, 8);
}
