/**
 * The monthly review: PeaK works out every fact deterministically, a local model turns the
 * facts into a short narrative and a prioritised action list, and every figure the model
 * wrote is checked against the facts it was given. The model never sees raw tables, never
 * does arithmetic, and never predicts anything.
 */
import { desc, eq } from "drizzle-orm";
import { readAttribution, readBenchmark, readDailySeries } from "./daily";
import { holdings, reviews, snapshotEntries, snapshots, type Db } from "./db";
import { applyLivePrices } from "./finance";
import { currentMonth, inr, inrCompact, inrDelta, monthLabel, pct, pctDelta, timeLabel } from "./format";
import { OVERLAP_BUCKETS } from "./insights";
import { ollamaChat } from "./ollama";
import { lastFetchedAt, readPriceCache } from "./prices";
import { portfolioFor } from "./queries";
import { readSettings } from "./settings";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, type AssetClass, type Settings } from "./types";

/**
 * House rules the review reasons with. Kept explicit so the owner can read them.
 * The materiality floor — 1% of net worth, never below `minFloor` — is the smallest move
 * worth making: under it, acting costs more attention than it returns. It scales with the
 * portfolio, so a ₹60,000 one is never told that ₹10,000 is the minimum worth doing.
 */
export const REVIEW_RULES = { bufferMonths: 6, dustPct: 1, tranches: 4, staleHours: 36, minFloor: 1_000, materialPct: 1, concentrationPct: 20 } as const;

type VsCost = { name: string; invested: number; value: number; gain: number; pct: number };

export type ReviewFacts = {
  profile: string;
  month: string; // YYYY-MM
  generatedAt: string;
  monthsTracked: number;
  holdingsCount: number;
  liveCovered: number;
  pricesAsOf: string | null;
  netWorth: number;
  basis: "live prices" | "monthly values";
  materialityFloor: number; // smallest amount worth acting on
  monthChange: { from: string; to: string; contribution: number; market: number } | null;
  ledger: { from: string; to: string; market: number; flows: number; movers: { name: string; change: number; pct: number | null }[] } | null;
  mix: { assetClass: AssetClass; label: string; value: number; pct: number; target: number | null; gapPts: number | null; gapRupees: number | null }[];
  cash: { total: number; monthlyExpenses: number | null; runwayMonths: number | null; buffer: number | null; surplus: number | null };
  deployment: { total: number; leftover: number; split: { label: string; amount: number; tranches: number; perTranche: number; material: boolean }[] } | null;
  sips: { total: number; items: { name: string; amount: number; day: number | null }[] };
  vsCost: { winners: VsCost[]; losers: VsCost[] };
  dust: { name: string; value: number; pctOfTotal: number }[];
  duplicates: { label: string; names: string[]; total: number }[];
  dataGaps: string[];
  returns: { gain: number; gainPct: number | null; sinceTracking: number | null; annualised: boolean; xirrPct: number | null };
  benchmark: { label: string; from: string; to: string; portfolioPct: number; benchPct: number } | null;
  concentration: { largest: { name: string; pct: number } | null; top: { name: string; pct: number }[]; inSingleStocksPct: number };
  changes: { added: { name: string; value: number }[]; removed: { name: string; value: number }[] };
};

/** Everything the review can talk about, computed from the profile's own database. */
export async function buildReviewFacts(db: Db, profileName: string): Promise<ReviewFacts> {
  const s = readSettings(db);
  const p = portfolioFor(db);
  const hs = db.select().from(holdings).all();
  const active = hs.filter((h) => h.isActive);
  const linkedIds = new Set(active.filter((h) => h.priceSource).map((h) => h.id));
  const cache = await readPriceCache(db);
  const live = applyLivePrices(p, cache, linkedIds);
  const useLive = live.covered > 0;
  const netWorth = useLive ? live.total : p.totalValue;
  const valued = p.holdings.map((h) => ({ ...h, now: live.byHolding.get(h.id)?.value ?? h.value }));

  const mix = ASSET_CLASSES.map((c) => {
    const value = valued.filter((h) => h.assetClass === c).reduce((sum, h) => sum + h.now, 0);
    const target = s.targets[c] ?? null;
    const share = netWorth > 0 ? (value / netWorth) * 100 : 0;
    return {
      assetClass: c,
      label: ASSET_CLASS_LABELS[c],
      value,
      pct: share,
      target,
      gapPts: target === null ? null : share - target,
      gapRupees: target === null ? null : (target / 100) * netWorth - value,
    };
  }).filter((r) => r.value > 0 || r.target !== null);

  const cashTotal = mix.find((m) => m.assetClass === "cash")?.value ?? 0;
  const expenses = s.monthlyExpenses && s.monthlyExpenses > 0 ? s.monthlyExpenses : null;
  const buffer = expenses === null ? null : expenses * REVIEW_RULES.bufferMonths;
  const runwayMonths = expenses === null ? null : cashTotal / expenses;
  const surplus = buffer === null ? null : Math.max(0, cashTotal - buffer);

  const materialityFloor = Math.max(REVIEW_RULES.minFloor, (netWorth * REVIEW_RULES.materialPct) / 100);

  // Deployment: spread the surplus over the classes short of target, in proportion to how
  // short they are. Each class gets only as many monthly tranches as its size justifies, so
  // the amount asked for in any one month always clears the floor — four ₹5,000 dribbles
  // become two ₹10,000 moves. Amounts are rounded to ₹100: this is a plan, not an invoice.
  let deployment: ReviewFacts["deployment"] = null;
  if (surplus !== null && surplus > 0) {
    const gaps = mix.filter((m) => m.assetClass !== "cash" && (m.gapRupees ?? 0) > 0).map((m) => ({ label: m.label, gap: m.gapRupees! }));
    const gapSum = gaps.reduce((sum, g) => sum + g.gap, 0);
    if (gapSum > 0) {
      const pot = Math.min(surplus, gapSum);
      const split = gaps
        .map((g) => {
          const raw = (g.gap / gapSum) * pot;
          const tranches = Math.min(REVIEW_RULES.tranches, Math.max(1, Math.floor(raw / materialityFloor)));
          const perTranche = Math.round(raw / tranches / 100) * 100;
          const amount = perTranche * tranches; // stays exactly tranches × per-tranche
          return { label: g.label, amount, tranches, perTranche, material: amount >= materialityFloor && perTranche > 0 };
        })
        .sort((a, b) => b.amount - a.amount);
      const total = split.filter((x) => x.material).reduce((sum, x) => sum + x.amount, 0);
      if (total > 0) deployment = { total, leftover: Math.max(0, surplus - total), split };
    }
  }

  const monthAttr = readAttribution(db, "month", "1M", 30);
  const ledger =
    monthAttr.from && monthAttr.to && monthAttr.rows.length > 0
      ? {
          from: monthAttr.from,
          to: monthAttr.to,
          market: monthAttr.total,
          flows: monthAttr.flows,
          movers: [...monthAttr.rows]
            .sort((a, b) => Math.abs(b.change) - Math.abs(a.change))
            .slice(0, 4)
            .map((r) => ({ name: r.name, change: r.change, pct: r.changePct })),
        }
      : null;

  const sipItems = active.filter((h) => h.sipAmount && h.sipAmount > 0).map((h) => ({ name: h.name, amount: h.sipAmount!, day: h.sipDay ?? null }));
  const nonCash = valued.filter((h) => h.assetClass !== "cash");
  const vs = nonCash.filter((h) => h.invested > 0).map((h) => ({ name: h.name, invested: h.invested, value: h.now, gain: h.now - h.invested, pct: ((h.now - h.invested) / h.invested) * 100 })).sort((a, b) => b.pct - a.pct);
  const dustLine = (netWorth * REVIEW_RULES.dustPct) / 100;
  const dust = nonCash.filter((h) => h.now > 0 && h.now < dustLine).map((h) => ({ name: h.name, value: h.now, pctOfTotal: (h.now / netWorth) * 100 }));
  const duplicates = OVERLAP_BUCKETS.map((b) => {
    const members = nonCash.filter((h) => b.re.test(h.name) && !b.exclude?.test(h.name));
    return { label: b.label, names: members.map((m) => m.name), total: members.reduce((sum, m) => sum + m.now, 0) };
  }).filter((d) => d.names.length >= 2);

  const pricesAsOf = lastFetchedAt(cache);
  const dataGaps: string[] = [];
  if (p.months.length < 2) dataGaps.push("Only one monthly update is recorded — month-over-month change, XIRR and the contribution chart unlock at two.");
  if (Object.keys(s.targets).length === 0) dataGaps.push("No target allocation is set, so drift can't be measured.");
  if (expenses === null) dataGaps.push("Monthly expenses aren't set, so runway and the deployment plan can't be computed.");
  const noUnits = p.holdings.filter((h) => linkedIds.has(h.id) && h.units === null).length;
  if (noUnits > 0) dataGaps.push(`${noUnits} holding${noUnits === 1 ? "" : "s"} linked to a live price ha${noUnits === 1 ? "s" : "ve"} no units recorded, so live prices can't value ${noUnits === 1 ? "it" : "them"}.`);
  if (linkedIds.size > 0 && (!pricesAsOf || Date.now() - Date.parse(pricesAsOf) > REVIEW_RULES.staleHours * 3_600_000)) {
    dataGaps.push(pricesAsOf ? `Live prices are stale (last successful refresh ${timeLabel(pricesAsOf)}).` : "Live prices have never been fetched.");
  }

  // How the money itself has done: against cost, and against the index over the same window.
  const returns = {
    gain: p.totalGain,
    gainPct: p.totalGainPct,
    sinceTracking: p.portfolioReturnPct,
    annualised: p.xirrAnnualized,
    xirrPct: p.portfolioXirr === null ? null : p.portfolioXirr * 100,
  };
  let benchmark: ReviewFacts["benchmark"] = null;
  const series = readDailySeries(db);
  if (series.length >= 2) {
    const bench = readBenchmark(db, series.map((x) => x.date));
    const covered = series.filter((x) => bench.has(x.date));
    const first = covered[0];
    const last = covered.at(-1);
    if (first && last && first !== last && first.index > 0) {
      benchmark = {
        label: "Nifty 50",
        from: first.date,
        to: last.date,
        portfolioPct: (last.index / first.index - 1) * 100,
        benchPct: (bench.get(last.date)! / bench.get(first.date)! - 1) * 100,
      };
    }
  }

  // Concentration is the opposite failure to idle cash, and just as worth naming.
  const ranked = [...valued].filter((h) => h.now > 0).sort((a, b) => b.now - a.now);
  const rankedNonCash = ranked.filter((h) => h.assetClass !== "cash");
  const share = (v: number) => (netWorth > 0 ? (v / netWorth) * 100 : 0);
  const concentration = {
    largest: rankedNonCash[0] ? { name: rankedNonCash[0].name, pct: share(rankedNonCash[0].now) } : null,
    top: rankedNonCash.slice(0, 3).map((h) => ({ name: h.name, pct: share(h.now) })),
    inSingleStocksPct: share(ranked.filter((h) => h.type === "stock").reduce((sum, h) => sum + h.now, 0)),
  };

  // What actually entered or left the portfolio between the last two monthly updates.
  const nameById = new Map(hs.map((h) => [h.id, h.name]));
  const entriesByMonth = new Map<string, Map<number, number>>();
  for (const r of db.select({ month: snapshots.month, holdingId: snapshotEntries.holdingId, value: snapshotEntries.value }).from(snapshotEntries).innerJoin(snapshots, eq(snapshots.id, snapshotEntries.snapshotId)).all()) {
    if (!entriesByMonth.has(r.month)) entriesByMonth.set(r.month, new Map());
    entriesByMonth.get(r.month)!.set(r.holdingId, r.value);
  }
  const latestEntries = p.latestMonth ? (entriesByMonth.get(p.latestMonth) ?? new Map()) : new Map<number, number>();
  const prevEntries = p.prevMonth ? (entriesByMonth.get(p.prevMonth) ?? new Map()) : new Map<number, number>();
  const changes = {
    added: p.prevMonth ? [...latestEntries].filter(([id, v]) => !prevEntries.has(id) && v > 0).map(([id, v]) => ({ name: nameById.get(id) ?? `#${id}`, value: v })) : [],
    removed: p.prevMonth ? [...prevEntries].filter(([id, v]) => v > 0 && !(latestEntries.get(id) ?? 0)).map(([id, v]) => ({ name: nameById.get(id) ?? `#${id}`, value: v })) : [],
  };

  return {
    profile: profileName,
    month: currentMonth(),
    generatedAt: new Date().toISOString(),
    monthsTracked: p.months.length,
    holdingsCount: active.length,
    liveCovered: live.covered,
    pricesAsOf,
    netWorth,
    basis: useLive ? "live prices" : "monthly values",
    materialityFloor,
    monthChange: p.prevMonth && p.latestMonth ? { from: p.prevMonth, to: p.latestMonth, contribution: p.monthContribution ?? 0, market: p.monthMarketGain ?? 0 } : null,
    ledger,
    mix,
    cash: { total: cashTotal, monthlyExpenses: expenses, runwayMonths, buffer, surplus },
    deployment,
    sips: { total: sipItems.reduce((sum, i) => sum + i.amount, 0), items: sipItems },
    vsCost: { winners: vs.filter((v) => v.pct > 0).slice(0, 3), losers: vs.filter((v) => v.pct < 0).slice(-3).reverse() },
    dust,
    duplicates,
    dataGaps,
    returns,
    benchmark,
    concentration,
    changes,
  };
}

/**
 * A review stored before a fact existed still has to open. Anything missing is filled with a
 * neutral value, so adding to the facts pack never takes the page down with an old row.
 */
export function normaliseFacts(raw: ReviewFacts): ReviewFacts {
  const f = raw as Partial<ReviewFacts>;
  return {
    ...raw,
    materialityFloor: f.materialityFloor ?? 0,
    mix: f.mix ?? [],
    sips: f.sips ?? { total: 0, items: [] },
    vsCost: f.vsCost ?? { winners: [], losers: [] },
    dust: f.dust ?? [],
    duplicates: f.duplicates ?? [],
    dataGaps: f.dataGaps ?? [],
    returns: f.returns ?? { gain: 0, gainPct: null, sinceTracking: null, annualised: false, xirrPct: null },
    benchmark: f.benchmark ?? null,
    concentration: f.concentration ?? { largest: null, top: [], inSingleStocksPct: 0 },
    changes: f.changes ?? { added: [], removed: [] },
  };
}

const norm = (s: string) => s.replace(/\s+/g, "").replace(/^[+−-]/, "");

/**
 * Renders the facts as the text the model reads, and records every rupee and percentage
 * figure (in each form the model might reasonably copy) so the output can be checked.
 */
export function factsToPrompt(f: ReviewFacts): { text: string; allowed: Set<string> } {
  const allowed = new Set<string>();
  // A copy rounded to the nearest ₹100 counts as copied. The check exists to catch invented
  // figures; flagging "₹17,500" for a true ₹17,527 on every review would only teach the
  // owner to ignore the flag. Anything further from a real figure than that is still caught.
  const money = (n: number) => {
    const rounded = Math.round(n / 100) * 100;
    for (const form of [inr(n), inrCompact(n), inrDelta(n), inr(Math.abs(n)), inrCompact(Math.abs(n)), inr(rounded), inrDelta(rounded), inr(Math.abs(rounded))]) allowed.add(norm(form));
    return inr(n);
  };
  const delta = (n: number) => {
    money(n);
    return inrDelta(n);
  };
  const percent = (n: number) => {
    for (const form of [pct(n), pct(n, 0), pctDelta(n), pct(Math.abs(n)), pct(Math.abs(n), 0)]) allowed.add(norm(form));
    return pct(n);
  };
  const signedPercent = (n: number) => {
    percent(n);
    return pctDelta(n);
  };

  const L: string[] = [];
  L.push(`PROFILE: ${f.profile} · review for ${monthLabel(f.month)} · generated ${timeLabel(f.generatedAt)}`);
  L.push(`DATA: ${f.monthsTracked} monthly update${f.monthsTracked === 1 ? "" : "s"} recorded · ${f.holdingsCount} active holdings · live prices cover ${f.liveCovered} of them${f.pricesAsOf ? ` (as of ${timeLabel(f.pricesAsOf)})` : ""}`);
  // The idle-cash decision outranks everything else, so it comes before any other number.
  if (f.cash.surplus !== null && f.cash.surplus > 0) {
    L.push(
      `HEADLINE — the decision facing the owner: ${money(f.cash.surplus)} of cash sits above the ${REVIEW_RULES.bufferMonths}-month buffer and is doing nothing (cash covers ${f.cash.runwayMonths!.toFixed(1)} months of expenses).`,
    );
  }
  L.push(`NET WORTH: ${money(f.netWorth)} (${f.basis})`);
  L.push(`MATERIALITY: only amounts of ${money(f.materialityFloor)} or more are worth acting on in this portfolio; anything smaller is noise.`);
  const r = f.returns;
  L.push(
    `RETURNS: ${delta(r.gain)} against what you put in${r.gainPct === null ? "" : ` (${signedPercent(r.gainPct)} on cost)`}` +
      (r.sinceTracking === null
        ? " · return since tracking began: not available until a second monthly update"
        : r.annualised
          ? ` · annualised XIRR ${signedPercent(r.xirrPct ?? 0)} a year since tracking began`
          : ` · ${signedPercent(r.sinceTracking)} on the money you have put in since tracking began (not annualised — under a year of history)`),
  );
  // Totals are given explicitly: a model asked for "how much did net worth move" will
  // otherwise add the parts itself, and a figure it computed can't be verified.
  L.push(
    f.monthChange
      ? `MONTH-OVER-MONTH (${monthLabel(f.monthChange.from)} → ${monthLabel(f.monthChange.to)}): net worth moved ${delta(f.monthChange.contribution + f.monthChange.market)} in total = new money ${delta(f.monthChange.contribution)} + market movement ${delta(f.monthChange.market)}`
      : "MONTH-OVER-MONTH: not available — this is the first month recorded",
  );
  if (f.ledger) {
    const movers = f.ledger.movers.map((m) => `${m.name} ${delta(m.change)}${m.pct === null ? "" : ` (${signedPercent(m.pct)})`}`).join("; ");
    L.push(
      `LAST 30 DAYS (daily ledger, ${f.ledger.from} → ${f.ledger.to}): net worth moved ${delta(f.ledger.market + f.ledger.flows)} in total = market movement ${delta(f.ledger.market)} + new money ${delta(f.ledger.flows)}. Biggest market moves: ${movers}`,
    );
  } else {
    L.push("LAST 30 DAYS: not available — daily tracking has no window to compare yet");
  }
  L.push(
    f.benchmark
      ? `VS ${f.benchmark.label.toUpperCase()} (${f.benchmark.from} → ${f.benchmark.to}, your performance excludes new money): you ${signedPercent(f.benchmark.portfolioPct)}, ${f.benchmark.label} ${signedPercent(f.benchmark.benchPct)}`
      : "VS THE INDEX: not available — not enough overlapping index history",
  );
  const ch = f.changes;
  L.push(
    ch.added.length || ch.removed.length
      ? `HOLDINGS THAT CHANGED since the previous monthly update: ${[
          ch.added.length ? `added ${ch.added.map((a) => `${a.name} (${money(a.value)})`).join(", ")}` : "",
          ch.removed.length ? `gone ${ch.removed.map((a) => `${a.name} (was ${money(a.value)})`).join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("; ")}`
      : "HOLDINGS THAT CHANGED: none added or removed since the previous monthly update",
  );
  L.push("MIX VS TARGETS:");
  for (const m of f.mix) {
    // The target is given in rupees as well as percent, or the model computes it itself.
    const t = m.target === null ? "no target" : `target ${percent(m.target)} = ${money(m.value + (m.gapRupees ?? 0))}`;
    const gap = m.gapPts === null || m.gapRupees === null ? "" : m.gapPts > 0 ? ` · over by ${Math.abs(m.gapPts).toFixed(1)} points (${money(Math.abs(m.gapRupees))} above target)` : m.gapPts < 0 ? ` · under by ${Math.abs(m.gapPts).toFixed(1)} points (${money(Math.abs(m.gapRupees))} short of target)` : " · on target";
    L.push(`- ${m.label}: ${money(m.value)} = ${percent(m.pct)} of net worth · ${t}${gap}`);
  }
  const con = f.concentration;
  const overLimit = con.largest !== null && con.largest.pct >= REVIEW_RULES.concentrationPct;
  // Within the limit there is nothing to say, so no name and no percentage are offered:
  // handed a figure, the model calls it "high" whatever it actually is.
  L.push(
    !con.largest
      ? "CONCENTRATION: nothing held outside cash"
      : overLimit
        ? `CONCENTRATION: ${con.largest.name} alone is ${percent(con.largest.pct)} of net worth, above the ${percent(REVIEW_RULES.concentrationPct)} single-holding limit · top three ${con.top.map((t) => `${t.name} ${percent(t.pct)}`).join(", ")} · individual stocks are ${percent(con.inSingleStocksPct)} of net worth`
        : `CONCENTRATION: no single holding is over the ${percent(REVIEW_RULES.concentrationPct)} limit — there is nothing to say about concentration, so say nothing.`,
  );
  const c = f.cash;
  L.push(
    `CASH: ${money(c.total)}` +
      (c.monthlyExpenses === null
        ? " · monthly expenses not set"
        : ` · monthly expenses ${money(c.monthlyExpenses)} · runway ${c.runwayMonths!.toFixed(1)} months · ${REVIEW_RULES.bufferMonths}-month buffer ${money(c.buffer!)} · surplus above the buffer ${money(c.surplus!)}`),
  );
  if (f.deployment) {
    const d = f.deployment;
    // Lead with this month's tranche — that is the number the owner acts on — and keep the
    // sub-floor classes visible but clearly marked as not worth an action.
    const line = (x: (typeof d.split)[number]) => `${x.label} ${money(x.perTranche)} this month (${money(x.amount)} over ${x.tranches} monthly tranche${x.tranches === 1 ? "" : "s"})`;
    const material = d.split.filter((x) => x.material);
    const tooSmall = d.split.filter((x) => !x.material);
    const thisMonth = material.reduce((sum, x) => sum + x.perTranche, 0);
    L.push("DEPLOYMENT PLAN (the surplus above the buffer, split by how far each class is under target; each class gets only as many monthly tranches as its size justifies, biggest first):");
    L.push(material.length ? `- ACT ON THESE: ${material.map(line).join("; ")}` : "- ACT ON THESE: none clear the materiality floor");
    // Named without amounts: given a small number, the model writes an action around it.
    if (tooSmall.length) L.push(`- NOT WORTH ACTING ON, no amounts given, never mention: ${tooSmall.map((x) => x.label).join(", ")}`);
    // The leftover is deliberately given no figure: handed a small number, the model writes
    // an action around it ("keep ₹6,967 in cash") instead of leaving it alone.
    L.push(`- This month's tranches total ${money(thisMonth)}; the whole plan totals ${money(d.total)}${d.leftover > 0 ? "; whatever remains stays in cash and needs no action or mention" : ""}.`);
  } else if (c.surplus !== null && c.surplus > 0) {
    // A surplus with nowhere to go: say so, or the model invents a destination.
    L.push(
      `DEPLOYMENT PLAN: none — every class is already at or above its target, so under your current targets the ${money(c.surplus)} surplus has nowhere to go. The question is whether the targets still reflect your plan.`,
    );
  } else if (c.surplus !== null && c.surplus === 0) {
    L.push("DEPLOYMENT PLAN: none — cash is at or below the buffer");
  }
  L.push(f.sips.items.length ? `SIPS: ${money(f.sips.total)} per month — ${f.sips.items.map((i) => `${i.name} ${money(i.amount)}${i.day ? ` on day ${i.day}` : ""}`).join("; ")}` : "SIPS: none recorded");
  const vsLine = (v: VsCost) => `${v.name} ${delta(v.gain)} (${signedPercent(v.pct)}) on ${money(v.invested)}`;
  L.push(`VS COST — biggest winners: ${f.vsCost.winners.map(vsLine).join("; ") || "none"}. Biggest losers: ${f.vsCost.losers.map(vsLine).join("; ") || "none"}`);
  L.push(f.dust.length ? `DUST (positions under ${REVIEW_RULES.dustPct}% of net worth): ${f.dust.map((d) => `${d.name} ${money(d.value)} (${percent(d.pctOfTotal)})`).join("; ")}` : "DUST: none");
  L.push(f.duplicates.length ? `DUPLICATES (the same exposure held more than once): ${f.duplicates.map((d) => `${d.label}: ${d.names.join(" + ")} = ${money(d.total)}`).join("; ")}` : "DUPLICATES: none detected");
  L.push(f.dataGaps.length ? `DATA GAPS: ${f.dataGaps.join(" ")}` : "DATA GAPS: none");
  // What deserves watching is a judgement, so PeaK ranks it rather than leaving it to the model:
  // real losses first, then duplicated exposure, then missing data, then dust.
  const watch: string[] = [];
  if (con.largest && con.largest.pct >= REVIEW_RULES.concentrationPct) watch.push(`${con.largest.name} alone is ${percent(con.largest.pct)} of net worth`);
  for (const v of f.vsCost.losers.filter((l) => l.pct <= -20)) watch.push(`${v.name} is ${signedPercent(v.pct)} vs cost (${delta(v.gain)} on ${money(v.invested)})`);
  for (const d of f.duplicates) watch.push(`the same exposure to ${d.label} is held twice — ${d.names.join(" + ")} = ${money(d.total)}`);
  for (const g of f.dataGaps) watch.push(g);
  for (const d of f.dust) watch.push(`${d.name} is dust at ${money(d.value)} (${percent(d.pctOfTotal)} of net worth)`);
  L.push(watch.length ? `WATCH CANDIDATES (best first, use these and no others): ${watch.slice(0, 5).map((w, i) => `${i + 1}) ${w}`).join(" ")}` : "WATCH CANDIDATES: none");
  L.push(
    `RULES: keep ${REVIEW_RULES.bufferMonths} months of expenses in cash; positions under ${REVIEW_RULES.dustPct}% of net worth are dust; deploy in ${REVIEW_RULES.tranches} tranches; never ask for a move smaller than ${money(f.materialityFloor)}.`,
  );
  return { text: L.join("\n"), allowed };
}

export const REVIEW_SYSTEM_PROMPT = `You are PeaK's monthly review: a calm, precise reviewer of ONE person's own portfolio, writing directly to its owner.

Rules you must not break:
1. Every rupee amount and every percentage you write must be copied exactly from FACTS, digit for digit. Never calculate, round, combine or estimate a new figure: if FACTS say ₹17,527 you write ₹17,527 — never ₹17,500, never "about ₹17,500", never "roughly ₹17.5K". If the figure you want is not in FACTS, write "not available" instead.
2. Never predict prices, returns or market direction, and never say what the market "will" or "should" do.
3. Never recommend buying or selling a stock, fund or product that is not already named in FACTS, and never name a new one.
4. No tax or legal advice. No greetings, no disclaimers, no praise of the app.
5. Be direct and specific. Short sentences.
6. Write prose in your own words. Never copy a FACTS label — the capitalised words before a colon or a dash — into your answer, and never write "Label: value" lines.

Write in Markdown, at most 450 words, with exactly these five sections and nothing else:

## Where you stand
3–5 flowing sentences. No bullets, no labels, no colons after a word. If FACTS contain a HEADLINE line, your first sentence must carry its figures in your own words — for example "₹X of your cash sits above your six-month buffer, which is N months of expenses doing nothing." Then net worth. Then name at most TWO classes — the two furthest from target — with their rupee gaps, and stop there. Never list three or more classes, and never mention a class that is on target. Mention CONCENTRATION only if FACTS say it is above the single-holding limit. When you name a target, use the rupee figure FACTS give for that class; the buffer is not a target.

## How it's doing
2–3 sentences drawn ONLY from the RETURNS and VS THE INDEX lines. State the gain against what was put in, and the return since tracking began. If FACTS give a VS THE INDEX line, give both figures exactly as written — yours and the index's — name the window using the dates FACTS give for it, and never subtract one from the other, never say "by X%", never say you beat or lagged it by an amount. Do not name a single holding here and do not mention this month's movement or the biggest movers: those belong in What changed, and repeating them wastes the section. Where FACTS say a figure isn't available, say so in a few words and move on. Never explain why a return happened and never say what comes next.

## What changed
2–4 sentences from FACTS: the month-over-month split into new money and market movement, the biggest movers, and any holdings added or removed. If the total move is smaller than the MATERIALITY figure, say the month was essentially flat and leave it there. If FACTS say the history is too short, say so in one sentence.

## Actions
2 to 4 bullets, ordered by the rupee amount involved, largest first. Each starts with a verb, carries its amount from FACTS, and ends with "because …" tied to a fact.
- Never turn anything FACTS mark "TOO SMALL TO ACT ON" into an action, and never propose a move below the MATERIALITY figure.
- A deployment action carries both of that class's figures, in this shape: "Deploy ₹<this month> into <class> this month (₹<total> over all four tranches) because …". Both numbers come from FACTS exactly as written.
- Allowed actions, and nothing else: deploy cash per the plan, consolidate a duplicated exposure from FACTS, close or keep a dust position from FACTS, fix a data gap, set a target.

## Watch
1–2 bullets taken from WATCH CANDIDATES in the order FACTS lists them, skipping any you already used as an action. Quote each one's figures. Use nothing else: no market commentary, no "monitor the market", no advice about volatility.`;

/** The action bullets under "## Actions", cleaned of markers. */
export function parseActions(output: string): string[] {
  const lines = output.split("\n");
  const out: string[] = [];
  let inActions = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,6}\s/.test(line)) {
      inActions = /^#{1,6}\s*actions?\b/i.test(line);
      continue;
    }
    if (!inActions) continue;
    const m = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (m) out.push(m[1].replace(/^\[[ x]\]\s*/i, "").replace(/\*\*/g, "").trim());
  }
  return out;
}

// A figure never ends in a comma: "₹61,22,447, with" must yield "₹61,22,447".
const FIGURE_RE = /[+−-]?₹\s?\d(?:[\d,]*\d)?(?:\.\d+)?\s?(?:K|L|Cr)?|[+−-]?\d+(?:\.\d+)?\s?%/g;

/** Rupee and percentage figures in the output that don't appear in the facts, as written. */
export function findUnverifiedFigures(output: string, allowed: Set<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of output.matchAll(FIGURE_RE)) {
    const token = m[0].trim();
    const key = norm(token);
    if (allowed.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(token);
  }
  return out;
}

export type ReviewRow = typeof reviews.$inferSelect;

/** Builds the facts, asks the local model, checks its figures, and stores the result. */
export async function generateReview(db: Db, profileName: string, ai: NonNullable<Settings["ai"]>): Promise<ReviewRow> {
  const facts = await buildReviewFacts(db, profileName);
  const { text, allowed } = factsToPrompt(facts);
  const { content, durationMs } = await ollamaChat(ai.baseUrl, ai.model, [
    { role: "system", content: REVIEW_SYSTEM_PROMPT },
    { role: "user", content: `FACTS\n${text}\n\nWrite the review now.` },
  ]);
  return db
    .insert(reviews)
    .values({
      month: facts.month,
      createdAt: new Date().toISOString(),
      model: ai.model,
      facts: JSON.stringify(facts),
      output: content,
      actions: JSON.stringify(parseActions(content)),
      unverified: JSON.stringify(findUnverifiedFigures(content, allowed)),
      durationMs,
    })
    .returning()
    .get();
}

export function listReviews(db: Db, limit = 8): ReviewRow[] {
  return db.select().from(reviews).orderBy(desc(reviews.createdAt)).limit(limit).all();
}

export function latestReviewFor(db: Db, month: string): ReviewRow | null {
  return db.select().from(reviews).where(eq(reviews.month, month)).orderBy(desc(reviews.createdAt)).limit(1).get() ?? null;
}
