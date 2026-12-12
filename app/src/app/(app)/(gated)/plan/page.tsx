import type { Metadata } from "next";
import Link from "next/link";
import { CounterfactualChart } from "@/components/charts/counterfactual-chart";
import { GoalFan } from "@/components/charts/goal-fan";
import { IconArrowRight, IconBriefcase, IconCalendar } from "@/components/icons";
import { CountUp, Reveal } from "@/components/motion";
import { PlanTax } from "@/components/plan-tax";
import { RebalanceClient } from "@/components/rebalance-client";
import { Empty, Figure, FigureRow, LinkButton, PageHeader, Section } from "@/components/ui";
import { readBenchmark, readDailySeries } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { applyLivePrices } from "@/lib/finance";
import { currentMonth, inrCompact, monthLabel, todayIst } from "@/lib/format";
import { buildRebalancePlan, counterfactual, estimateReturns, projectGoal, type ClassPosition, type GoalProjection } from "@/lib/plan";
import { readPriceCache } from "@/lib/prices";
import { getHoldingEntries, getPortfolio, getSettings, listHoldings } from "@/lib/queries";
import { buildTaxView, holdingTax, isListedEquity, TAX_RULES, type HoldingTaxRow } from "@/lib/tax";
import { ASSET_CLASS_LABELS } from "@/lib/types";

export const metadata: Metadata = { title: "Plan" };

const inlineLink =
  "text-accent hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** Whole months from "YYYY-MM" to "YYYY-MM" (calendar arithmetic, zone-free). */
const monthsUntil = (from: string, to: string) => {
  const [fy, fm] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  return (ty - fy) * 12 + (tm - fm);
};

export default async function PlanPage() {
  const conn = await pageConn();
  if (!conn) return null;
  const { db, profile } = conn;
  const today = todayIst();

  const holdings = await listHoldings();
  const p = await getPortfolio();
  // One Empty covers both prerequisites: planning needs holdings AND a first month.
  if (holdings.length === 0 || !p.latestMonth) {
    const noHoldings = holdings.length === 0;
    return (
      <>
        <PageHeader eyebrow={`${profile.name} · Plan`} title="The planning desk" />
        <Empty
          icon={noHoldings ? <IconBriefcase size={22} /> : <IconCalendar size={22} />}
          title="Nothing to plan yet"
          body={
            noHoldings
              ? "Add your holdings first — rebalancing, the index test, the goal line and the tax lens all start from what you own."
              : "Record your first monthly update — every plan on this page is rehearsed against those numbers."
          }
          action={
            <LinkButton href={noHoldings ? "/holdings/new" : `/snapshots/${currentMonth()}`}>
              {noHoldings ? "Add first holding" : "Enter this month's values"} <IconArrowRight />
            </LinkButton>
          }
        />
      </>
    );
  }

  const settings = await getSettings();
  const cache = await readPriceCache(db);
  const linkedIds = new Set(holdings.filter((h) => h.priceSource).map((h) => h.id));
  const live = applyLivePrices(p, cache, linkedIds);
  const totalNow = live.covered > 0 ? live.total : p.totalValue;

  // ---- Rebalance inputs: snapshot values by class, the same basis as Overview's drift ----
  const positions: ClassPosition[] = p.byClass.filter((c) => c.value > 0).map((c) => ({ assetClass: c.assetClass, value: c.value }));
  const hasTargets = Object.values(settings.targets).some((t) => (t ?? 0) > 0);
  const driftBefore = hasTargets ? buildRebalancePlan(positions, settings.targets, 0, false).driftBefore : null;

  // ---- Index counterfactual: real daily flows replayed through the benchmark ----
  const series = readDailySeries(db);
  const bench = readBenchmark(
    db,
    series.map((s) => s.date),
  );
  const cf = counterfactual(series, bench);

  // ---- Goal projection ----
  const goal = settings.goal;
  const startMonth = currentMonth();
  let projection: GoalProjection | null = null;
  if (goal) {
    const estimate = estimateReturns(p.series);
    // Planned monthly investing, else the average of the last ≤6 recorded contributions.
    const recent = p.series
      .map((s) => s.contribution)
      .filter((c): c is number => c !== null)
      .slice(-6);
    const monthly = goal.monthly ?? (recent.length > 0 ? Math.max(0, recent.reduce((t, c) => t + c, 0) / recent.length) : 0);
    projection = projectGoal({ startValue: totalNow, monthly, estimate, targetAmount: goal.amount });
  }

  // ---- Tax lens: FIFO lots for every listed-equity holding with an unbroken units chain ----
  const equityHoldings = p.holdings.filter((h) => h.isActive && isListedEquity(h));
  const entriesById = await Promise.all(equityHoldings.map((h) => getHoldingEntries(h.id)));
  const taxRows: HoldingTaxRow[] = [];
  const brokenChain: string[] = [];
  equityHoldings.forEach((h, i) => {
    const row = holdingTax({ id: h.id, name: h.name }, entriesById[i], cache.get(h.id)?.price ?? h.price ?? null, today);
    if (row) taxRows.push(row);
    else brokenChain.push(h.name);
  });
  // Named exclusions keep the estimate honest: everything that isn't listed equity, plus
  // equity holdings whose monthly units record has gaps (estimate refused, not guessed).
  const excluded = [...p.holdings.filter((h) => !(h.isActive && isListedEquity(h))).map((h) => h.name), ...brokenChain];
  const taxView = buildTaxView(taxRows, excluded);

  const figures = [
    driftBefore !== null && <Figure key="drift" label="Allocation drift" value={`${driftBefore.toFixed(1)}pp`} sub="vs your targets" />,
    goal && (
      <Figure
        key="goal"
        label="Goal progress"
        value={<CountUp value={goal.amount > 0 ? (totalNow / goal.amount) * 100 : 0} format="pct" />}
        sub={`${inrCompact(totalNow)} of ${inrCompact(goal.amount)}`}
      />
    ),
    taxRows.length > 0 && <Figure key="tax" label="Tax if sold today" value={<CountUp value={taxView.totals.estTax} format="inr" />} sub={TAX_RULES.asOf} />,
  ].filter(Boolean);

  return (
    <>
      <PageHeader
        eyebrow={`${profile.name} · Plan`}
        title="The planning desk"
        subtitle="Where decisions get rehearsed before money moves — rebalancing, the index test, the goal line and the tax bill, all from your own numbers."
        figures={figures.length > 0 ? <FigureRow>{figures}</FigureRow> : undefined}
      />

      <Section
        label="Rebalance"
        title="What if you moved money"
        meta={
          <Link href="/settings" className={`font-medium ${inlineLink}`}>
            Edit targets
          </Link>
        }
      >
        <Reveal delay={70} className="min-w-0">
          <RebalanceClient positions={positions} targets={settings.targets} classLabels={ASSET_CLASS_LABELS} />
        </Reveal>
      </Section>

      <Section label="Benchmark" title="The index test">
        <Reveal delay={70} className="min-w-0">
          {cf ? (
            <CounterfactualChart cf={cf} />
          ) : (
            <p className="max-w-xl text-[13.5px] leading-relaxed text-ink-2">
              Needs about two weeks of benchmark history — it builds automatically with the daily capture.
            </p>
          )}
        </Reveal>
      </Section>

      <Section label="Goal" title="Where this is going">
        <Reveal delay={70} className="min-w-0">
          {goal && projection ? (
            <>
              <GoalFan projection={projection} target={goal.amount} startMonth={startMonth} />
              {goal.date && <GoalDateLine reachP50={projection.reach.p50} targetMonths={monthsUntil(startMonth, goal.date)} dateLabel={monthLabel(goal.date)} />}
            </>
          ) : (
            <div>
              <p className="max-w-xl text-[13.5px] leading-relaxed text-ink-2">
                Name a target amount and this section projects when your own history&apos;s returns get you there — a range, never a promise.
              </p>
              <div className="mt-4">
                <LinkButton href="/settings" variant="secondary">
                  Set a goal
                </LinkButton>
              </div>
            </div>
          )}
        </Reveal>
      </Section>

      <Section label="Tax" title="If you sold today">
        <Reveal delay={70} className="min-w-0">
          <PlanTax view={taxView} today={today} />
        </Reveal>
      </Section>
    </>
  );
}

/** One sentence placing the median reach against the owner's own target month. */
function GoalDateLine({ reachP50, targetMonths, dateLabel }: { reachP50: number | null; targetMonths: number; dateLabel: string }) {
  const text =
    reachP50 === null
      ? `The median path does not reach the goal within the horizon — behind your ${dateLabel} target.`
      : reachP50 === targetMonths
        ? `The median path lands right on your ${dateLabel} target.`
        : reachP50 < targetMonths
          ? `On the median path you would get there about ${targetMonths - reachP50} month${targetMonths - reachP50 === 1 ? "" : "s"} ahead of your ${dateLabel} target.`
          : `On the median path you would get there about ${reachP50 - targetMonths} month${reachP50 - targetMonths === 1 ? "" : "s"} behind your ${dateLabel} target.`;
  return <p className="mt-4 text-[13.5px] leading-relaxed text-ink-2">{text}</p>;
}
