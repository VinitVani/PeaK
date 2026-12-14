import type { Metadata } from "next";
import Link from "next/link";
import type { Breakdown, MoveRow } from "@/components/charts/move-breakdown";
import { DailyChart } from "@/components/charts/daily-chart";
import { DrawdownChart } from "@/components/charts/drawdown-chart";
import { PeakTerrain } from "@/components/charts/peak-terrain";
import { IconAlert, IconArrowRight, IconBriefcase, IconCalendar, IconCheck } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { ScrubProvider } from "@/components/scrub";
import { Dial } from "@/components/streak-dial";
import { TodayHero, type PeriodFigure } from "@/components/today-tiles";
import { CaptureNowButton, TodayBootstrap } from "@/components/today-client";
import { Badge, Delta, Empty, LinkButton, PageHeader, Section } from "@/components/ui";
import { buildAlerts, nextSipDate, type Alert, type HoldingMove } from "@/lib/alerts";
import { dailyRowCount, hasRowsToday, readAttribution, readBenchmark, readDailySeries, readHoldingPeaks, readStreak, type Attribution } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { dayMoveLabel } from "@/lib/finance";
import { currentMonth, dateShort, inr, inrCompact, inrDelta, monthLabel, pct, pctDelta, timeLabel, todayIst } from "@/lib/format";
import { readMarket } from "@/lib/market";
import { lastFetchedAt } from "@/lib/prices";
import { getLivePortfolio, getPortfolio, getSettings, listHoldings } from "@/lib/queries";
import { ASSET_CLASS_LABELS } from "@/lib/types";

export const metadata: Metadata = { title: "Today" };

/** "2026-01" → "Jan '26" for the terrain's floor labels. */
const shortMonth = (m: string) => `${monthLabel(m).slice(0, 3)} '${m.slice(2, 4)}`;

function greeting(): string {
  const h = Number(
    new Date().toLocaleTimeString("en-GB", {
      timeZone: "Asia/Kolkata",
      hour: "2-digit",
      hour12: false,
    }),
  );
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

/** Market movement as a share of the whole portfolio at the start of the window. */
const movePct = (a: Attribution) => (a.startTotal > 0 ? (a.total / a.startTotal) * 100 : 0);
const flowsNote = (a: Attribution) => (Math.abs(a.flows) >= 1 ? ` · ${inrDelta(a.flows)} new money excluded` : "");

/** DAILY-09: how many days a window really covers — the ledger can be younger than the range. */
const spanDays = (a: Attribution) => (a.from && a.to ? Math.round((Date.parse(`${a.to}T00:00:00Z`) - Date.parse(`${a.from}T00:00:00Z`)) / 86400000) : 0);

/** Hours since an ISO timestamp (Infinity when missing). Kept outside render for purity. */
function hoursSince(iso: string | null): number {
  return iso ? (Date.now() - Date.parse(iso)) / 3600000 : Infinity;
}

export default async function TodayPage() {
  const conn = await pageConn();
  if (!conn) return null;
  const { db, profile } = conn;
  const today = todayIst();
  const holdings = await listHoldings();
  const dateLabel = new Date().toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata",
    weekday: "long",
    day: "numeric",
    month: "long",
  });

  if (holdings.length === 0) {
    return (
      <>
        <PageHeader eyebrow={profile.name} title={greeting()} subtitle={dateLabel} />
        <Empty
          icon={<IconBriefcase size={22} />}
          title="Start with your Groww reports"
          body="Download your mutual fund order history and stock reports from Groww, put them in the engine's Groww folder, then sync. This page then becomes your daily briefing."
          action={
            <LinkButton href="/portfolio?sync=preview#groww-sync">
              Sync from Groww <IconArrowRight />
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
        <PageHeader eyebrow={profile.name} title={greeting()} subtitle={dateLabel} />
        <Empty
          icon={<IconCalendar size={22} />}
          title="Sync from Groww"
          body="Daily tracking starts once your Groww reports have been synced."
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
  const { cache, live, hasLive } = await getLivePortfolio();
  const fetchedAt = lastFetchedAt(cache);
  const lastAttempt = Array.from(cache.values()).reduce<string | null>((a, c) => (!a || c.fetchedAt > a ? c.fetchedAt : a), null);

  const series = readDailySeries(db);
  const periods = [readAttribution(db, "day", "Today", 0), readAttribution(db, "week", "1W", 7), readAttribution(db, "month", "1M", 30), readAttribution(db, "quarter", "3M", 90)];
  const [day, week, month, quarter] = periods;
  const peaks = readHoldingPeaks(db);
  const market = readMarket(db);
  const bench = Object.fromEntries(
    readBenchmark(
      db,
      series.map((s) => s.date),
    ),
  );
  const { streak, checkedInToday } = readStreak(db);

  // Time underwater: distance below the performance index's own running high — flows are
  // already excluded because it runs on `index`, not raw value. Needs some history to mean anything.
  let runningMax = 0;
  const drawdown =
    series.length >= 8
      ? series.map((s) => {
          runningMax = Math.max(runningMax, s.index);
          return { date: s.date, dd: runningMax > 0 ? (s.index / runningMax - 1) * 100 : 0 };
        })
      : [];

  // DAILY-01: capture when today has no values yet, or linked prices haven't been tried for 4h.
  // A fund NAV cached without its day move (fetched before funds reported one) hides the fund
  // from Latest move until the next refresh — re-fetch, at most hourly.
  const navWithoutMove = Array.from(cache.values()).some((c) => c.source === "mfapi" && c.price !== null && c.dayChangePct === null && !c.error);
  const needsCapture = !hasRowsToday(db) || (live.linked > 0 && (hoursSince(lastAttempt) > 4 || (navWithoutMove && hoursSince(lastAttempt) > 1)));

  const totalNow = hasLive ? live.total : p.totalValue;
  // Latest move: each priced holding's own last one-day move (NAVs lag stock prices by a day,
  // so fund moves would otherwise vanish from a same-day comparison). The ledger's day-on-day
  // split is the fallback for portfolios without live prices.
  const unpricedShare = totalNow > 0 ? 100 - (live.dayCoveredValue / totalNow) * 100 : 0;
  const todayTile =
    live.dayChange !== null
      ? {
          amount: live.dayChange,
          pct: live.dayChangePct ?? 0,
          label: `${dayMoveLabel(live, today)}${unpricedShare >= 0.5 ? ` · ${pct(unpricedShare, 0)} not priced daily` : ""}`,
        }
      : day.from !== null
        ? {
            amount: day.total,
            pct: movePct(day),
            label: `vs ${dateShort(day.from)} · all holdings${flowsNote(day)}`,
          }
        : null;

  // ---- Figure breakdowns: every holding's share of each figure's number ----
  const nowById = new Map(p.holdings.map((h) => [h.id, live.byHolding.get(h.id)?.value ?? h.value]));
  const gainRows: MoveRow[] = p.holdings.map((h) => {
    const now = nowById.get(h.id)!;
    return {
      id: h.id,
      name: h.name,
      assetClass: h.assetClass,
      start: h.invested,
      end: now,
      change: now - h.invested,
      pct: h.invested > 0 ? ((now - h.invested) / h.invested) * 100 : null,
    };
  });
  const investedNow = p.holdings.reduce((t, h) => t + h.invested, 0);
  const gainNow = totalNow - investedNow;
  // CALC-22: the percentage counts only holdings with a cost, the same rule Portfolio uses.
  const costed = p.holdings.filter((h) => h.invested > 0);
  const costedInvested = costed.reduce((t, h) => t + h.invested, 0);
  const gainPctNow = costedInvested > 0 ? (costed.reduce((t, h) => t + (live.byHolding.get(h.id)?.value ?? h.value) - h.invested, 0) / costedInvested) * 100 : null;
  const latestRows: MoveRow[] = p.holdings.map((h) => {
    const lv = live.byHolding.get(h.id);
    const lp = cache.get(h.id);
    const now = nowById.get(h.id)!;
    if (!lv || lv.dayChangePct === null)
      return {
        id: h.id,
        name: h.name,
        assetClass: h.assetClass,
        start: null,
        end: now,
        change: 0,
        pct: null,
      };
    const start = lv.value / (1 + lv.dayChangePct / 100);
    const dated = lv.priceDate && lv.priceDate !== today ? dateShort(lv.priceDate) : null;
    return {
      id: h.id,
      name: h.name,
      assetClass: h.assetClass,
      start,
      end: lv.value,
      change: lv.value - start,
      pct: lv.dayChangePct,
      note: lp?.source === "mfapi" ? `NAV ${dated ?? "today"}` : dated ? `Price ${dated}` : undefined,
    };
  });
  const windowRows = (a: Attribution): MoveRow[] => {
    const byId = new Map(a.rows.map((r) => [r.holdingId, r]));
    return p.holdings.map((h) => {
      const r = byId.get(h.id);
      return r
        ? {
            id: h.id,
            name: h.name,
            assetClass: h.assetClass,
            start: r.start,
            end: r.end,
            change: r.change,
            pct: r.changePct,
          }
        : {
            id: h.id,
            name: h.name,
            assetClass: h.assetClass,
            start: null,
            end: nowById.get(h.id)!,
            change: 0,
            pct: null,
          };
    });
  };
  const windowBreakdown = (a: Attribution, key: string, title: string): Breakdown | undefined =>
    a.from && a.to
      ? {
          key,
          title,
          subtitle: "Each holding's market move over the window — purchases, sales and new holdings are new money, not gains.",
          total: a.total,
          pct: movePct(a),
          range: `${dateShort(a.from)} → ${dateShort(a.to)}`,
          rows: windowRows(a),
          flows: a.flows,
          startLabel: "Start",
          endLabel: "End",
          changeLabel: "Market move",
        }
      : undefined;
  const breakdowns: Record<string, Breakdown | undefined> = {
    networth: {
      key: "networth",
      title: "Net worth · gain by holding",
      subtitle: "What each holding has gained or lost since you bought it (current value − money invested).",
      total: gainNow,
      pct: gainPctNow,
      range: `${inr(investedNow)} invested → ${inr(totalNow)} now`,
      rows: gainRows,
      flows: 0,
      startLabel: "Invested",
      endLabel: "Value now",
      changeLabel: "Gain",
    },
    latest:
      live.dayChange !== null
        ? {
            key: "latest",
            title: "Latest move · by holding",
            subtitle: "Each holding's last one-day price move: stocks vs the previous close, mutual funds latest NAV vs the one before.",
            total: live.dayChange,
            pct: live.dayChangePct,
            range: dayMoveLabel(live, today),
            rows: latestRows,
            flows: 0,
            startLabel: "Before",
            endLabel: "Now",
            changeLabel: "Move",
          }
        : windowBreakdown(day, "latest", "Latest move · by holding"),
    week: windowBreakdown(week, "week", "This week · by holding"),
    month: windowBreakdown(month, "month", "This month · by holding"),
  };

  const figures: PeriodFigure[] = [
    {
      key: "latest",
      label: "Latest move",
      value: todayTile ? inrDelta(todayTile.amount) : "—",
      raw: todayTile ? { value: todayTile.amount, format: "inrDelta" } : undefined,
      chip: todayTile ? { value: todayTile.amount, text: pctDelta(todayTile.pct) } : undefined,
      context: todayTile ? todayTile.label : "Capturing today’s values…",
    },
    {
      key: "week",
      label: "This week",
      value: week.from ? inrDelta(week.total) : "—",
      raw: week.from ? { value: week.total, format: "inrDelta" } : undefined,
      chip: week.from ? { value: week.total, text: pctDelta(movePct(week)) } : undefined,
      context: week.from ? `since ${dateShort(week.from)}${flowsNote(week)}` : "Needs a week of history",
    },
    {
      key: "month",
      label: "This month",
      value: month.from ? inrDelta(month.total) : "—",
      raw: month.from ? { value: month.total, format: "inrDelta" } : undefined,
      chip: month.from ? { value: month.total, text: pctDelta(movePct(month)) } : undefined,
      // DAILY-09: label the span actually covered, not a flat "90d".
      context: month.from
        ? `since ${dateShort(month.from)}${quarter.from && quarter.from !== month.from ? ` · ${spanDays(quarter)}d ${pctDelta(movePct(quarter))}` : ""}`
        : "Needs a month of history",
    },
  ];

  const seriesHigh = series.reduce<{ total: number; date: string } | null>((acc, s) => (!acc || s.total > acc.total ? { total: s.total, date: s.date } : acc), null);
  const sips = holdings.map((h) => ({
    id: h.id,
    name: h.name,
    sipAmount: h.sipAmount,
    sipDay: h.sipDay,
  }));
  // Alerts use the same latest move as the figure (fund NAVs included); the ledger's last
  // day-on-day split is the fallback. DAILY-08: a long gap is labelled as such, not "today".
  const ledgerGap = day.from ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${day.from}T00:00:00Z`)) / 86400000) : 1;
  const alertMoves: HoldingMove[] =
    live.dayChange !== null
      ? latestRows
          .filter((r) => r.change !== 0)
          .map((r) => {
            const d = live.byHolding.get(r.id)?.priceDate;
            return { holdingId: r.id, name: r.name, change: r.change, changePct: r.pct, when: !d || d === today ? "today" : `on ${dateShort(d)}` };
          })
      : day.rows.map((r) => ({ holdingId: r.holdingId, name: r.name, change: r.change, changePct: r.changePct, when: ledgerGap <= 1 ? "today" : `since ${dateShort(day.from!)}` }));
  const alerts = buildAlerts({
    today,
    latestMonth: p.latestMonth,
    holdings: p.holdings,
    live: hasLive ? live : null,
    moves: alertMoves,
    netWorth: totalNow,
    peaks,
    sips,
    cache,
    seriesHigh,
    latestTotal: series.at(-1)?.total ?? null,
  });

  const upcoming = sips
    .filter((s) => s.sipAmount && s.sipDay)
    .map((s) => ({ ...s, date: nextSipDate(today, s.sipDay!) }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(0, 6);
  const sipMonthTotal = sips.reduce((t, s) => t + (s.sipAmount ?? 0), 0);

  return (
    <>
      <TodayBootstrap profileId={profile.id} needsBackfill={dailyRowCount(db) === 0} needsCapture={needsCapture} checkedIn={checkedInToday} />

      <PageHeader
        eyebrow={`${profile.name} · Today`}
        title={greeting()}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>{dateLabel}</span>
            {fetchedAt && (
              <>
                <span className="text-muted">·</span>
                <span className="text-muted">prices {timeLabel(fetchedAt)}</span>
              </>
            )}
            {streak > 0 && (
              <>
                <span className="text-muted">·</span>
                <Badge tone={streak >= 7 ? "good" : "accent"}>{streak}-day streak</Badge>
              </>
            )}
          </span>
        }
        action={
          <>
            <CaptureNowButton profileId={profile.id} />
            <LinkButton href="/portfolio" variant="secondary">
              Full overview <IconArrowRight />
            </LinkButton>
          </>
        }
      />

      {/* Time scrub: hovering the daily chart makes the hero travel to that date. */}
      <ScrubProvider>
      <TodayHero
        netWorth={{
          total: totalNow,
          exact: inr(totalNow),
          live: hasLive,
          spark: series.length >= 2 ? series.slice(-30).map((s) => s.total) : undefined,
        }}
        figures={figures}
        breakdowns={breakdowns}
        art={
          p.series.length >= 2 ? (
            <PeakTerrain
              series={p.series.map((s) => ({ month: s.month, byClass: s.byClass }))}
              summitLabel={`ATH ${inrCompact(Math.max(...p.series.map((s) => s.value), totalNow))}`}
              monthLabels={[shortMonth(p.series[0].month), shortMonth(p.series.at(-1)!.month)]}
              ariaLabel={`Net worth as a mountain range by asset class, ${monthLabel(p.series[0].month)} to ${monthLabel(p.latestMonth)}: ${inr(p.series[0].value)} to ${inr(totalNow)}.`}
              classLabels={ASSET_CLASS_LABELS}
            />
          ) : undefined
        }
      />

      <Section label="Daily" title="Performance">
        {series.length >= 2 ? (
          <DailyChart series={series} bench={bench} />
        ) : (
          <p className="max-w-xl text-[13px] leading-relaxed text-ink-2">Daily history builds automatically from here — the chart appears once there are two days of values.</p>
        )}

        <div className="mt-10 grid gap-x-12 gap-y-10 lg:grid-cols-2 [&>*]:min-w-0">
          {drawdown.length >= 8 && <DrawdownChart data={drawdown} />}
          <div className="min-w-0">
            <header className="mb-4">
              <h3 className="text-[14.5px] font-semibold tracking-tight">Discipline</h3>
              <p className="mt-0.5 text-[12.5px] text-ink-2">Check-ins and data coverage — the habit behind the numbers.</p>
            </header>
            <Dial
              value={streak}
              max={30}
              label="Check-in streak"
              sub={streak > 0 ? `${streak} day${streak === 1 ? "" : "s"} in a row · capture runs on its own each evening` : "Opens count once a day"}
            />
            <div className="mt-5 space-y-1.5 font-mono text-[11px] text-muted tnum">
              <p>
                {series.length} day{series.length === 1 ? "" : "s"} of daily history
              </p>
              <p>
                {live.covered} of {p.holdings.length} holdings priced live
              </p>
              {checkedInToday && <p>Checked in today</p>}
            </div>
          </div>
        </div>
      </Section>
      </ScrubProvider>

      <div className="mt-12 grid items-start gap-x-12 gap-y-12 xl:grid-cols-3">
        <Section
          title="Needs attention"
          meta={<span className="font-mono text-[11px] text-muted">{alerts.length ? `${alerts.length} thing${alerts.length > 1 ? "s" : ""} worth a look` : "Nothing urgent"}</span>}
          className="min-w-0 xl:col-span-2"
        >
          <Reveal>
            {alerts.length === 0 ? (
              <p className="flex items-center gap-2 text-[13px] text-ink-2">
                <IconCheck className="text-good" /> All quiet. Prices are fresh, nothing moved sharply, no SIPs due this week.
              </p>
            ) : (
              <ul className="divide-y divide-line">
                {alerts.map((a, i) => (
                  <Reveal as="li" key={i} delay={i * 70}>
                    <AlertRow a={a} />
                  </Reveal>
                ))}
              </ul>
            )}
          </Reveal>
        </Section>

        <div className="min-w-0">
          <Reveal delay={80}>
            <Section
              title="Market pulse"
              meta={<span className="font-mono text-[11px] text-muted">{market[0]?.priceDate ? `As of ${dateShort(market[0].priceDate)}` : "Indices, gold and the rupee"}</span>}
            >
              <ul className="divide-y divide-line">
                {market.map((mk, i) => (
                  <Reveal as="li" key={mk.symbol} delay={i * 50} className="flex items-center justify-between gap-3 py-2.5 text-[13px] first:pt-0 last:pb-0">
                    <span className="min-w-0 truncate text-ink-2">{mk.label}</span>
                    <span className="tnum text-right">
                      <span className="font-medium">
                        {mk.price === null
                          ? "—"
                          : mk.kind === "fx"
                            ? mk.price.toFixed(2)
                            : mk.price.toLocaleString("en-IN", {
                                maximumFractionDigits: 0,
                              })}
                      </span>
                      <span className="ml-2 inline-block w-16 text-right">
                        <Delta value={mk.dayChangePct} text={mk.dayChangePct === null ? "—" : pctDelta(mk.dayChangePct)} className="text-[12px]" />
                      </span>
                    </span>
                  </Reveal>
                ))}
              </ul>
            </Section>
          </Reveal>

          <Reveal delay={160} className="mt-12">
            <Section title="Up next" meta={sipMonthTotal ? <span className="font-mono text-[11px] text-muted">{inrCompact(sipMonthTotal)} of SIPs each month</span> : undefined}>
            <ul className="divide-y divide-line">
              {upcoming.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 py-2.5 text-[13px] first:pt-0 last:pb-0">
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{s.name}</span>
                    <span className="font-mono text-[11px] text-muted">{dateShort(s.date)}</span>
                  </span>
                  <span className="tnum font-medium">{inr(s.sipAmount!)}</span>
                </li>
              ))}
              <li className="flex items-center justify-between gap-3 py-2.5 text-[13px] first:pt-0 last:pb-0">
                <span className="min-w-0">
                  <span className="block font-medium">Groww sync</span>
                  <span className="font-mono text-[11px] text-muted">{p.latestMonth < currentMonth() ? `figures run to ${monthLabel(p.latestMonth)}` : `up to date for ${monthLabel(p.latestMonth)}`}</span>
                </span>
                <Link
                  href="/portfolio?sync=preview#groww-sync"
                  className="whitespace-nowrap rounded-sm text-[12.5px] font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  Sync
                </Link>
              </li>
            </ul>
            </Section>
          </Reveal>
        </div>
      </div>

      {settings.telegram === null && (
        <p className="mt-12 flex items-center gap-2 text-[12.5px] text-muted">
          <IconAlert size={14} /> Want this as a message every evening? Connect Telegram in{" "}
          <Link href="/settings" className="rounded-sm text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
            Settings
          </Link>
          .
        </p>
      )}
    </>
  );
}

/** One alert's content — the enclosing `Reveal as="li"` supplies the list item. */
function AlertRow({ a }: { a: Alert }) {
  const dot = a.tone === "warn" ? "bg-bad" : a.tone === "good" ? "bg-good" : "bg-accent";
  const inner = (
    <div className="flex items-start gap-3">
      <span className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />
      <div className="min-w-0">
        <p className="text-[13.5px] font-medium">{a.title}</p>
        <p className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{a.body}</p>
      </div>
    </div>
  );
  return a.href ? (
    <Link
      href={a.href}
      className="-mx-3 block rounded-lg px-3 py-3.5 transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      {inner}
    </Link>
  ) : (
    <div className="py-3.5">{inner}</div>
  );
}
