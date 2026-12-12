import type { Metadata } from "next";
import Link from "next/link";
import { AllocationBars } from "@/components/charts/allocation-bars";
import { ContributionChart } from "@/components/charts/contribution-chart";
import { EquityMix, type MixSegment } from "@/components/charts/equity-mix";
import { HoldingBars, type BarRow } from "@/components/charts/holding-bars";
import { HoldingsTreemap, type TreemapItem } from "@/components/charts/holdings-treemap";
import { NetWorthChart } from "@/components/charts/net-worth-chart";
import { ReturnsHeatmap } from "@/components/charts/returns-heatmap";
import { WaterfallChart, type WaterfallRow } from "@/components/charts/waterfall-chart";
import { IconArrowRight, IconBriefcase, IconCalendar } from "@/components/icons";
import { CountUp, Reveal } from "@/components/motion";
import { RefreshPrices } from "@/components/refresh-prices";
import { Badge, ClassDot, Delta, Empty, Figure, FigureRow, LinkButton, PageHeader, Section, Td, Th } from "@/components/ui";
import { readAttribution } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { applyLivePrices, dayMoveLabel, type HoldingSummary, type Portfolio } from "@/lib/finance";
import { currentMonth, dateShort, inr, inrDelta, inrPrecise, monthLabel, pct, pctDelta, timeLabel } from "@/lib/format";
import { buildInsights, PASSIVE_RE, type Insight } from "@/lib/insights";
import { lastFetchedAt, readPriceCache } from "@/lib/prices";
import { getPortfolio, getSettings, listHoldings } from "@/lib/queries";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, HOLDING_TYPE_LABELS, type AssetClass } from "@/lib/types";

export const metadata: Metadata = { title: "Overview" };

const inlineLink =
  "text-accent hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent";

/** CALC-06 / CALC-18: annualised XIRR once there's a year of history; before that, the plain return on cost. */
function ReturnCell({ xirr, returnPct, annualized }: { xirr: number | null; returnPct: number | null; annualized: boolean }) {
  if (xirr === null || returnPct === null) return <span className="text-muted">—</span>;
  return annualized ? (
    <>
      {pct(xirr * 100)}
      <div className="text-[11.5px] font-normal text-muted">p.a.</div>
    </>
  ) : (
    <>
      {pctDelta(returnPct)}
      <div className="text-[11.5px] font-normal text-muted">on cost</div>
    </>
  );
}

function ReturnFigure({ p, totalGainPctNow }: { p: Portfolio; totalGainPctNow: number | null }) {
  if (p.portfolioXirr === null || p.portfolioReturnPct === null) {
    return (
      <Figure
        label="Return since purchase"
        value={totalGainPctNow === null ? "—" : <CountUp value={totalGainPctNow} format="pctDelta" />}
        sub="Absolute · returns since tracking unlock next month"
      />
    );
  }
  if (p.xirrAnnualized) {
    return <Figure label="XIRR" value={<CountUp value={p.portfolioXirr * 100} format="pct" />} sub={`Annualised · since ${monthLabel(p.months[0])}`} />;
  }
  return <Figure label="Return since tracking" value={<CountUp value={p.portfolioReturnPct} format="pctDelta" />} sub={"On the money you've put in · XIRR after 1 year"} />;
}

/** Boxless sub-panel header matching ChartShell's title row, for the pure-HTML charts. */
function PanelHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <header className="mb-4">
      <h3 className="text-[14.5px] font-semibold tracking-tight">{title}</h3>
      {subtitle && <p className="text-[12.5px] text-ink-2 mt-0.5">{subtitle}</p>}
    </header>
  );
}

export default async function OverviewPage() {
  const conn = await pageConn();
  if (!conn) return null;
  const { db, profile } = conn;
  // CALC-25: read the day's move from the same ledger split Today uses, so one holding can't
  // be "+₹3K" here and "+₹2.2K" there.
  const dayAttr = readAttribution(db, "day", "Today", 0);
  const holdings = await listHoldings();
  if (holdings.length === 0) {
    return (
      <>
        <PageHeader eyebrow={profile.name} title="Welcome to PeaK" />
        <Empty
          icon={<IconBriefcase size={22} />}
          title="Start by adding your holdings"
          body="Add each bank account, mutual fund, stock, bond and retirement account once. Then record their values every month to see how everything moves together."
          action={
            <LinkButton href="/holdings/new">
              Add first holding <IconArrowRight />
            </LinkButton>
          }
        />
      </>
    );
  }

  const p = await getPortfolio();
  if (!p.latestMonth) {
    return (
      <>
        <PageHeader eyebrow={profile.name} title="Almost there" />
        <Empty
          icon={<IconCalendar size={22} />}
          title="Record your first monthly update"
          body={`You have ${holdings.length} holding${holdings.length > 1 ? "s" : ""}. Enter their current values to build your first snapshot.`}
          action={
            <LinkButton href={`/snapshots/${currentMonth()}`}>
              Enter this month&apos;s values <IconArrowRight />
            </LinkButton>
          }
        />
      </>
    );
  }

  const settings = await getSettings();
  const isStale = p.latestMonth < currentMonth();
  const hasHistory = p.series.length >= 2;

  const linkedIds = new Set(holdings.filter((h) => h.priceSource).map((h) => h.id));
  const cache = await readPriceCache(db);
  const live = applyLivePrices(p, cache, linkedIds);
  const fetchedAt = lastFetchedAt(cache);
  const lastAttempt = Array.from(cache.values()).reduce<string | null>((a, c) => (!a || c.fetchedAt > a ? c.fetchedAt : a), null);
  const hasLive = live.covered > 0;
  const nameById = new Map(holdings.map((h) => [h.id, h.name]));

  const insights = buildInsights(p, settings, hasLive ? live : null);

  const totalNow = hasLive ? live.total : p.totalValue;
  const totalGainNow = totalNow - p.totalInvested;

  // Per-holding "now" values (live where available) feed every composition view.
  const valued = p.holdings.map((h) => {
    const lv = live.byHolding.get(h.id);
    return { ...h, lv, now: lv?.value ?? h.value };
  });
  // CALC-22: the percentage counts only holdings that have a cost basis — a zero-cost
  // holding (inherited shares, ESOPs) has value on one side of the ratio and nothing on the
  // other, which read as "+550%".
  const costedNow = valued.filter((h) => h.invested > 0);
  const costedInvestedNow = costedNow.reduce((sum, h) => sum + h.invested, 0);
  const totalGainPctNow = costedInvestedNow > 0 ? (costedNow.reduce((sum, h) => sum + (h.now - h.invested), 0) / costedInvestedNow) * 100 : null;
  // CALC-16: allocation on the same live basis as the treemap and weights.
  const allocation = ASSET_CLASSES.map((c) => {
    const value = valued.filter((h) => h.assetClass === c).reduce((s, h) => s + h.now, 0);
    return { assetClass: c, value, pct: totalNow > 0 ? (value / totalNow) * 100 : 0, target: settings.targets[c] };
    // CALC-21: a class with a target but nothing in it still gets a row, so the gap is visible.
  }).filter((r) => r.value > 0 || r.target !== undefined);
  const treemapItems: TreemapItem[] = valued
    .filter((h) => h.now > 0)
    .map((h) => ({ holdingId: h.id, name: h.name, size: h.now, assetClass: h.assetClass, pct: (h.now / totalNow) * 100 }));
  const gainRows: BarRow[] = valued
    .filter((h) => h.assetClass !== "cash" && h.invested > 0)
    .map((h) => ({ id: h.id, name: h.name, pct: ((h.now - h.invested) / h.invested) * 100, amount: h.now - h.invested, sub: inr(h.now) }));
  // CALC-25: same basis as Today's "Latest move" — each priced holding's own last one-day
  // move (fund NAVs included). The ledger split is the fallback for unpriced portfolios.
  const valuedById = new Map(valued.map((h) => [h.id, h]));
  const liveRows = valued
    .filter((h) => h.lv && h.lv.dayChangePct !== null)
    .map((h) => ({ id: h.id, name: h.name, pct: h.lv!.dayChangePct!, amount: h.now - h.now / (1 + h.lv!.dayChangePct! / 100), sub: inr(h.now) }));
  const todayRows: BarRow[] =
    liveRows.length > 0
      ? liveRows
      : dayAttr.rows
          .filter((r) => r.changePct !== null && valuedById.has(r.holdingId))
          .map((r) => ({ id: r.holdingId, name: r.name, pct: r.changePct!, amount: r.change, sub: inr(valuedById.get(r.holdingId)!.now) }));

  const equity = valued.filter((h) => h.assetClass === "equity");
  const equityTotal = equity.reduce((s, h) => s + h.now, 0);
  const seg = (key: string, label: string, color: string, pick: (h: (typeof equity)[number]) => boolean): MixSegment => {
    const rows = equity.filter(pick);
    return { key, label, color, value: rows.reduce((s, h) => s + h.now, 0), names: rows.map((h) => h.name) };
  };
  // UI-11: themed tokens instead of hard-coded hex.
  const equitySegments: MixSegment[] = [
    seg("index", "Index funds & ETFs", "var(--c-eq-index)", (h) => PASSIVE_RE.test(h.name)),
    seg("active", "Active mutual funds", "var(--c-eq-active)", (h) => !PASSIVE_RE.test(h.name) && h.type === "mf"),
    seg("stocks", "Direct stocks", "var(--c-eq-stocks)", (h) => !PASSIVE_RE.test(h.name) && h.type !== "mf"),
  ];

  // Group holdings by asset class, largest class first.
  const groups = ASSET_CLASSES.map((c) => ({ assetClass: c, rows: p.holdings.filter((h) => h.assetClass === c) }))
    .filter((g) => g.rows.length > 0)
    .map((g) => ({
      ...g,
      value: g.rows.reduce((s, h) => s + h.value, 0),
      liveValue: g.rows.reduce((s, h) => s + (live.byHolding.get(h.id)?.value ?? h.value), 0),
      invested: g.rows.reduce((s, h) => s + h.invested, 0),
    }))
    .sort((a, b) => b.value - a.value);

  const linkedWithoutUnits = p.holdings.filter((h) => linkedIds.has(h.id) && h.units === null).length;

  // Monthly rhythm: each month's market move as a % of the previous month-end value
  // (flows excluded — same split buildPortfolio already computes). First month has no
  // baseline, so it gets a null cell to anchor the grid's span.
  const heatmapCells = p.series.map((s, i) => {
    if (i === 0) return { month: s.month, pct: null };
    const prevValue = p.series[i - 1].value;
    return { month: s.month, pct: prevValue > 0 && s.marketGain !== null ? (s.marketGain / prevValue) * 100 : null };
  });
  const showHeatmap = p.series.length >= 3;

  // This month's move by holding, from the daily ledger (market movement only).
  const monthAttr = readAttribution(db, "month", "1M", 30);
  const attrSorted = [...monthAttr.rows].sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  const attrTop = attrSorted.filter((r) => Math.abs(r.change) >= 1).slice(0, 8);
  const attrRest = attrSorted.filter((r) => !attrTop.includes(r)).reduce((s, r) => s + r.change, 0);
  const waterfallRows: WaterfallRow[] = attrTop.map((r) => ({ name: r.name, change: r.change }));
  if (Math.abs(attrRest) >= 0.5) waterfallRows.push({ name: "Everything else", change: attrRest });
  const showWaterfall = Boolean(monthAttr.from && monthAttr.to && waterfallRows.length > 0);

  return (
    <>
      <PageHeader
        eyebrow={`${profile.name} · Overview`}
        title="The full picture"
        subtitle={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>Last update {monthLabel(p.latestMonth)}</span>
            <span className="text-muted">·</span>
            <span>{p.holdings.length} holdings</span>
            <span className="text-muted">·</span>
            <span>
              {p.months.length} month{p.months.length > 1 ? "s" : ""} of history
            </span>
            {live.linked > 0 && (
              <>
                <span className="text-muted">·</span>
                {hasLive ? (
                  <span className="inline-flex items-center gap-1.5">
                    <span className="live-dot inline-block w-1.5 h-1.5 rounded-full bg-good" aria-hidden />
                    <span className="text-ink font-medium">Live</span>
                    <span className="text-muted">
                      {live.covered}/{p.holdings.length} holdings{fetchedAt ? ` · ${timeLabel(fetchedAt)}` : ""}
                    </span>
                  </span>
                ) : lastAttempt && linkedWithoutUnits > 0 ? (
                  // UI-07: say why nothing is live instead of "fetching…" forever.
                  <span className="text-muted">
                    record units for linked holdings in the{" "}
                    <Link href={`/snapshots/${p.latestMonth}`} className={inlineLink}>
                      monthly update
                    </Link>{" "}
                    to see live values
                  </span>
                ) : lastAttempt ? (
                  <span className="text-muted">no live prices available yet</span>
                ) : (
                  <span className="text-muted">fetching live prices…</span>
                )}
              </>
            )}
          </span>
        }
        action={
          <>
            {live.linked > 0 && <RefreshPrices profileId={profile.id} lastAttemptAt={lastAttempt} />}
            <LinkButton href={`/snapshots/${currentMonth()}`} variant={isStale ? "primary" : "secondary"}>
              {isStale ? `Update ${monthLabel(currentMonth())}` : "Edit this month"}
              <IconArrowRight />
            </LinkButton>
          </>
        }
        figures={
          <FigureRow>
            <Figure
              label="Net worth"
              value={<CountUp value={totalNow} format="inrCompact" />}
              hero
              badge={hasLive ? <Badge tone="good">Live</Badge> : undefined}
              delta={hasLive ? { value: live.change, text: `${inrDelta(live.change)} (${pctDelta(live.changePct ?? 0)})` } : undefined}
              sub={hasLive ? `since ${monthLabel(p.latestMonth)} update` : <span className="tnum">{inr(p.totalValue)}</span>}
            />
            <Figure label="Invested" value={<CountUp value={p.totalInvested} format="inrCompact" />} sub={<span className="tnum">{inr(p.totalInvested)}</span>} />
            <Figure
              label="Gain since purchase"
              value={<CountUp value={totalGainNow} format="inrDelta" />}
              delta={totalGainPctNow === null ? undefined : { value: totalGainPctNow, text: pctDelta(totalGainPctNow) }}
              sub="on cost"
            />
            <ReturnFigure p={p} totalGainPctNow={totalGainPctNow} />
            {hasHistory ? (
              <Figure
                label="Monthly change"
                value={p.monthChange === null ? "—" : <CountUp value={p.monthChange} format="inrDelta" />}
                delta={p.monthChangePct === null ? undefined : { value: p.monthChangePct, text: pctDelta(p.monthChangePct) }}
                sub={p.monthChangePct === null ? "First month" : p.prevMonth ? `${monthLabel(p.prevMonth)} → ${monthLabel(p.latestMonth)}` : undefined}
              />
            ) : live.dayChange !== null ? (
              <Figure
                label="Latest move"
                value={<CountUp value={live.dayChange} format="inrDelta" />}
                delta={{ value: live.dayChangePct, text: pctDelta(live.dayChangePct ?? 0) }}
                sub={dayMoveLabel(live)}
              />
            ) : (
              <Figure
                label="Since last update"
                value={hasLive ? <CountUp value={live.change} format="inrDelta" /> : "—"}
                sub={hasLive ? `vs ${monthLabel(p.latestMonth)} values` : "Link holdings to live prices"}
              />
            )}
          </FigureRow>
        }
      />

      {live.errors.length > 0 && (
        <p role="status" className="mb-8 border-l-2 border-warn pl-3.5 text-[13px] leading-[1.6] text-ink-2">
          <span className="font-medium text-ink">Some prices couldn&apos;t be refreshed.</span>{" "}
          {live.errors.map((e) => `${nameById.get(e.holdingId)} — ${e.error}`).join("; ")}
        </p>
      )}

      {/* Observations */}
      {insights.length > 0 && (
        <Section label="Observations" title="What stands out" meta={<span>What the numbers say right now</span>}>
          <InsightList items={insights} />
        </Section>
      )}

      {/* Allocation */}
      <Section
        label="Allocation"
        title="Where the money sits"
        action={
          <Link href="/settings" className={`font-medium ${inlineLink}`}>
            Set targets
          </Link>
        }
      >
        <Reveal delay={70} className="min-w-0">
          <div className="grid gap-10 lg:grid-cols-2 items-start">
            <div className="min-w-0">
              <HoldingsTreemap items={treemapItems} />
            </div>
            <div className="min-w-0">
              <PanelHeader title="Equity mix" subtitle="Index products vs. active funds vs. single stocks" />
              <EquityMix segments={equitySegments} total={equityTotal} />
            </div>
          </div>
          {allocation.length > 0 && (
            <div className="mt-10 min-w-0">
              <PanelHeader title="Allocation vs target" subtitle="By asset class, at live values where available" />
              <AllocationBars rows={allocation} />
            </div>
          )}
        </Reveal>
      </Section>

      {/* Performance (needs two months) */}
      <Section label="Performance" title="How it has moved">
        {hasHistory ? (
          <Reveal delay={70} className="min-w-0 space-y-12">
            <NetWorthChart series={p.series} />
            <ContributionChart series={p.series} />
          </Reveal>
        ) : (
          <p className="max-w-2xl text-[13.5px] leading-[1.6] text-ink-2">
            <span className="font-medium text-ink">History charts appear after your second monthly update.</span> Net worth over time, contributions vs. market
            movement, monthly change and returns all need at least two months —{" "}
            <Link href={`/snapshots/${currentMonth()}`} className={inlineLink}>
              record {monthLabel(currentMonth())}
            </Link>{" "}
            {isStale ? "now" : "again at month end"} to unlock them.
          </p>
        )}
        {(showHeatmap || showWaterfall) && (
          <Reveal delay={140} className="mt-12 grid gap-x-12 gap-y-10 lg:grid-cols-2">
            {showHeatmap && (
              <div className="min-w-0">
                <ReturnsHeatmap cells={heatmapCells} />
              </div>
            )}
            {showWaterfall && (
              <div className="min-w-0">
                <WaterfallChart
                  rows={waterfallRows}
                  title="Where this month&apos;s move came from"
                  subtitle="Market movement only — SIPs and new money are excluded"
                  range={`${dateShort(monthAttr.from!)} → ${dateShort(monthAttr.to!)}`}
                />
              </div>
            )}
          </Reveal>
        )}
      </Section>

      {/* Per-holding performance */}
      <Section
        label="Holdings"
        title="What's working"
        action={
          <Link href="/holdings" className={`font-medium ${inlineLink}`}>
            All holdings
          </Link>
        }
      >
        <Reveal delay={70} className="min-w-0 space-y-12">
          <HoldingBars title="Gain since purchase" subtitle="Live value vs. what you paid, per holding." rows={gainRows} amountLabel="Gain" posLabel="Above cost" negLabel="Below cost" />
          {todayRows.length > 0 && (
            <HoldingBars
              title="Latest move"
              subtitle={liveRows.length > 0 ? `${dayMoveLabel(live)} — each holding's last one-day price move.` : `Market movement since ${dateShort(dayAttr.from!)} — new money excluded.`}
              rows={todayRows}
              amountLabel="Today"
              posLabel="Up today"
              negLabel="Down today"
            />
          )}
        </Reveal>
      </Section>

      {/* The full statement of holdings */}
      <Section
        label="Detail"
        title="Every holding"
        meta={<span>{hasLive ? "Grouped by asset class · live = fetched price × recorded units" : "Grouped by asset class"}</span>}
      >
        <Reveal delay={70} className="relative overflow-x-auto">
          <table className="w-full text-[13px] tnum min-w-[980px]">
            <thead>
              <tr className="border-b border-line">
                <Th>Holding</Th>
                <Th align="right">Invested</Th>
                <Th align="right">{monthLabel(p.latestMonth)}</Th>
                {live.linked > 0 && <Th align="right">Live</Th>}
                <Th align="right">Gain</Th>
                <Th align="right">Return</Th>
                <Th align="right">1 mo</Th>
                <Th align="right">Weight</Th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <GroupRows key={g.assetClass} group={g} live={live.byHolding} linkedIds={linkedIds} showLive={live.linked > 0} totalValue={totalNow} />
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-line-strong font-semibold">
                <Td>Total portfolio</Td>
                <Td align="right">{inr(p.totalInvested)}</Td>
                <Td align="right">{inr(p.totalValue)}</Td>
                {live.linked > 0 && (
                  <Td align="right">
                    {hasLive ? (
                      <>
                        <div>{inr(live.total)}</div>
                        <div className="text-[12px] font-normal">
                          <Delta value={live.change} text={inrDelta(live.change)} />
                        </div>
                      </>
                    ) : (
                      "—"
                    )}
                  </Td>
                )}
                <Td align="right">
                  <Delta value={totalGainNow} text={inrDelta(totalGainNow)} />
                  {totalGainPctNow !== null && <div className="text-[12px] font-normal text-muted">{pctDelta(totalGainPctNow)}</div>}
                </Td>
                <Td align="right">
                  <ReturnCell xirr={p.portfolioXirr} returnPct={p.portfolioReturnPct} annualized={p.xirrAnnualized} />
                </Td>
                <Td align="right">
                  <Delta value={p.monthChangePct} text={p.monthChangePct === null ? "—" : pctDelta(p.monthChangePct)} />
                </Td>
                <Td align="right">100%</Td>
              </tr>
            </tfoot>
          </table>
        </Reveal>
      </Section>
    </>
  );
}

function InsightList({ items }: { items: Insight[] }) {
  const toneOf = (i: Insight): "good" | "warn" | "neutral" => (i.tone === "good" ? "good" : i.tone === "warn" ? "warn" : "neutral");
  return (
    <ul className="divide-y divide-line">
      {items.map((i, idx) => (
        <Reveal key={idx} as="li" delay={idx * 70} className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
          <span className="w-[84px] shrink-0 pt-0.5">
            <Badge tone={toneOf(i)}>{i.category}</Badge>
          </span>
          <p className="min-w-0 text-[14px] leading-[1.6] text-ink">{i.text}</p>
        </Reveal>
      ))}
    </ul>
  );
}

function GroupRows({
  group,
  live,
  linkedIds,
  showLive,
  totalValue,
}: {
  group: { assetClass: AssetClass; rows: HoldingSummary[]; value: number; liveValue: number; invested: number };
  live: ReturnType<typeof applyLivePrices>["byHolding"];
  linkedIds: Set<number>;
  showLive: boolean;
  totalValue: number;
}) {
  const isCash = group.assetClass === "cash";
  const gGain = group.liveValue - group.invested;
  return (
    <>
      <tr className="border-b border-line">
        <Td className="py-2">
          <span className="inline-flex items-center gap-2 font-semibold text-[12.5px]">
            <ClassDot assetClass={group.assetClass} size={9} />
            {ASSET_CLASS_LABELS[group.assetClass]}
            <span className="text-muted font-normal font-mono text-[11px]">· {group.rows.length}</span>
          </span>
        </Td>
        <Td align="right" className="py-2 text-ink-2">
          {isCash ? "" : inr(group.invested)}
        </Td>
        <Td align="right" className="py-2 font-medium">
          {inr(group.value)}
        </Td>
        {showLive && (
          <Td align="right" className="py-2 font-medium">
            {group.liveValue !== group.value ? inr(group.liveValue) : ""}
          </Td>
        )}
        <Td align="right" className="py-2">
          {isCash ? "" : <Delta value={gGain} text={inrDelta(gGain)} />}
        </Td>
        <Td className="py-2" />
        <Td className="py-2" />
        <Td align="right" className="py-2 text-ink-2">
          {totalValue > 0 ? pct((group.liveValue / totalValue) * 100) : "—"}
        </Td>
      </tr>
      {group.rows.map((h) => {
        const lv = live.get(h.id);
        const gain = lv ? lv.value - h.invested : h.gain;
        const gainPct = h.invested > 0 ? (gain / h.invested) * 100 : null;
        const weight = totalValue > 0 ? ((lv?.value ?? h.value) / totalValue) * 100 : NaN;
        return (
          <tr key={h.id} className="border-b border-line last:border-0 hover:bg-surface-2 transition-colors">
            <Td>
              <Link
                href={`/holdings/${h.id}`}
                className="font-medium hover:text-accent transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                {h.name}
              </Link>
              <div className="text-[12px] text-muted mt-0.5">
                {HOLDING_TYPE_LABELS[h.type]}
                {h.institution ? ` · ${h.institution}` : ""}
                {h.units !== null && h.units > 0 ? ` · ${h.units} units` : ""}
              </div>
            </Td>
            <Td align="right" className="text-ink-2">
              {isCash ? "—" : inr(h.invested)}
            </Td>
            <Td align="right" className={lv ? "text-ink-2" : "font-medium"}>
              {inr(h.value)}
            </Td>
            {showLive && (
              <Td align="right">
                {lv ? (
                  <>
                    <div className="font-medium">{inr(lv.value)}</div>
                    <div className="text-[12px]">
                      <Delta value={lv.change} text={`${inrDelta(lv.change)} (${pctDelta(lv.changePct ?? 0)})`} />
                    </div>
                    <div className="text-[11.5px] text-muted">
                      {inrPrecise(lv.price)}
                      {lv.priceDate ? ` · ${dateShort(lv.priceDate)}` : ""}
                      {lv.stale ? " · last good price" : lv.dayChangePct !== null ? ` · day ${pctDelta(lv.dayChangePct)}` : ""}
                    </div>
                  </>
                ) : linkedIds.has(h.id) ? (
                  <span className="text-[12px] text-muted">{h.units === null ? "no units recorded" : "no price yet"}</span>
                ) : (
                  <span className="text-muted">—</span>
                )}
              </Td>
            )}
            <Td align="right">
              {isCash ? (
                <span className="text-muted">—</span>
              ) : (
                <>
                  <Delta value={gain} text={inrDelta(gain)} />
                  {gainPct !== null && <div className="text-[12px] text-muted">{pctDelta(gainPct)}</div>}
                </>
              )}
            </Td>
            <Td align="right">{isCash ? <span className="text-muted">—</span> : <ReturnCell xirr={h.xirr} returnPct={h.returnPct} annualized={h.annualized} />}</Td>
            <Td align="right">
              <Delta value={h.monthChangePct} text={h.monthChangePct === null ? "—" : pctDelta(h.monthChangePct)} />
            </Td>
            <Td align="right" className="text-ink-2">
              {pct(weight)}
            </Td>
          </tr>
        );
      })}
    </>
  );
}
