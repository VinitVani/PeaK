import type { Metadata } from "next";
import Link from "next/link";
import { IconArrowRight, IconBriefcase, IconCalendar } from "@/components/icons";
import { CountUp, Reveal } from "@/components/motion";
import { PlanTax } from "@/components/plan-tax";
import { RebalanceClient } from "@/components/rebalance-client";
import { Empty, Figure, FigureRow, LinkButton, PageHeader, Section } from "@/components/ui";
import { pageConn } from "@/lib/db";
import { inrCompact, todayIst } from "@/lib/format";
import { buildRebalancePlan, type ClassPosition } from "@/lib/plan";
import { getHoldingEntries, getLivePortfolio, getPortfolio, getSettings, listHoldings } from "@/lib/queries";
import { buildTaxView, holdingTax, isListedEquity, TAX_RULES, type HoldingTaxRow } from "@/lib/tax";
import { ASSET_CLASS_LABELS } from "@/lib/types";

export const metadata: Metadata = { title: "Plan" };

const inlineLink =
  "text-accent hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

export default async function PlanPage() {
  const conn = await pageConn();
  if (!conn) return null;
  const { profile } = conn;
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
          body="Sync your Groww reports first — rebalancing, the index test, the goal line and the tax lens all start from what you own."
          action={
            <LinkButton href="/portfolio?sync=preview#groww-sync">
              Sync from Groww <IconArrowRight />
            </LinkButton>
          }
        />
      </>
    );
  }

  const settings = await getSettings();
  const { cache, totalNow, byClassNow } = await getLivePortfolio();

  // ---- Rebalance inputs: today's value per class, the same basis as Portfolio's allocation ----
  const positions: ClassPosition[] = byClassNow;
  const hasTargets = Object.values(settings.targets).some((t) => (t ?? 0) > 0);
  const driftBefore = hasTargets ? buildRebalancePlan(positions, settings.targets, 0, false).driftBefore : null;

  const goal = settings.goal;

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

      <Section label="Tax" title="If you sold today">
        <Reveal delay={70} className="min-w-0">
          <PlanTax view={taxView} today={today} />
        </Reveal>
      </Section>
    </>
  );
}
