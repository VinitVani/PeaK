import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { DrawdownChart, type DrawdownPoint } from "@/components/charts/drawdown-chart";
import { HoldingHistory } from "@/components/charts/holding-history";
import { DangerForm } from "@/components/danger-form";
import { CountUp, Reveal } from "@/components/motion";
import { Badge, Delta, Figure, FigureRow, LinkButton, PageHeader, Section, Td, Th } from "@/components/ui";
import { setHoldingActive } from "@/lib/actions";
import { readHoldingDaily, readHoldingPeaks } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { applyLivePrices, holdingRollingXirr, type EntryRow } from "@/lib/finance";
import { dateShort, inr, inrDelta, inrPrecise, monthLabel, ordinal, pct, pctDelta } from "@/lib/format";
import { readLookThrough } from "@/lib/fund-portfolios";
import { EXPOSURE_KIND_LABELS, type LookHolding } from "@/lib/lookthrough";
import { readPriceCache } from "@/lib/prices";
import { getHolding, getHoldingEntries, getPortfolio, listHoldings } from "@/lib/queries";
import { ASSET_CLASS_LABELS, HOLDING_TYPE_LABELS, type AssetClass, type HoldingType } from "@/lib/types";

export async function generateMetadata({ params }: PageProps<"/holdings/[id]">): Promise<Metadata> {
  const { id } = await params;
  const holdingId = Number(id);
  if (!Number.isInteger(holdingId)) return { title: "Holding" };
  try {
    const holding = await getHolding(holdingId);
    return { title: holding?.name ?? "Holding" };
  } catch {
    // Signed out or locked: the page itself handles access; the tab keeps a generic name.
    return { title: "Holding" };
  }
}

/** CALC-24: a recorded price only measures the market while it still reconciles with the value. */
const reconciles = (e: EntryRow) =>
  e.price !== null && e.units !== null && e.price > 0 && Math.abs(e.units * e.price - e.value) <= Math.max(1, e.value * 0.005);

/** CALC-19: the month's market move — price move on units held when priced, else Δvalue − Δinvested. */
function monthMove(prev: EntryRow | undefined, cur: EntryRow): number | null {
  if (!prev) return null;
  if (reconciles(prev) && reconciles(cur)) return prev.units! * (cur.price! - prev.price!);
  return cur.value - prev.value - (cur.invested - prev.invested);
}

export default async function HoldingDossierPage({ params }: PageProps<"/holdings/[id]">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { db } = conn;
  const { id } = await params;
  const holdingId = Number(id);
  if (!Number.isInteger(holdingId)) notFound();
  const holding = await getHolding(holdingId);
  if (!holding) notFound();

  const [p, entries, holdingsAll] = await Promise.all([getPortfolio(), getHoldingEntries(holdingId), listHoldings(true)]);
  const summary = p.holdings.find((h) => h.id === holdingId);

  // Same valuation as Overview: live prices overlaid on the latest monthly values.
  const linkedIds = new Set(holdingsAll.filter((h) => h.priceSource).map((h) => h.id));
  const cache = await readPriceCache(db);
  const live = applyLivePrices(p, cache, linkedIds);
  const lv = holding.priceSource ? live.byHolding.get(holdingId) : undefined;

  const daily = readHoldingDaily(db, holdingId);
  const peak = readHoldingPeaks(db).get(holdingId);
  const rollingByMonth = new Map(holdingRollingXirr(entries).map((r) => [r.month, r.xirr]));

  // Underwater series from the holding's own flow-free performance index.
  let runningMax = 0;
  const drawdown: DrawdownPoint[] =
    daily.length >= 8
      ? daily.map((s) => {
          runningMax = Math.max(runningMax, s.index);
          return { date: s.date, dd: runningMax > 0 ? (s.index / runningMax - 1) * 100 : 0 };
        })
      : [];

  // Look-through, exactly as /exposure reads it: cache only, never a fetch on render.
  // Only a fund linked by scheme code can have a breakdown, so skip the read otherwise.
  const canLookThrough = holding.priceSource === "mfapi" && !!holding.symbol;
  const symbolById = new Map(holdingsAll.map((h) => [h.id, h.symbol]));
  const valued: LookHolding[] = p.holdings
    .map((h) => ({ id: h.id, name: h.name, type: h.type, assetClass: h.assetClass, symbol: symbolById.get(h.id) ?? null, value: live.byHolding.get(h.id)?.value ?? h.value }))
    .filter((h) => h.value > 0);
  const fund = canLookThrough && valued.length > 0 ? readLookThrough(db, valued).result.funds.find((f) => f.holdingId === holdingId) : undefined;

  const valueNow = lv?.value ?? summary?.value ?? 0;
  const gainNow = summary ? valueNow - summary.invested : null;
  const gainPctNow = summary && summary.invested > 0 && gainNow !== null ? (gainNow / summary.invested) * 100 : null;
  const dayMove = lv && lv.dayChangePct !== null ? lv.value - lv.value / (1 + lv.dayChangePct / 100) : null;

  // The journey table calls a move "this month's" only against the month right before it —
  // a gap in the register spans more than a month, so it shows "—" instead.
  const monthBefore = new Map<string, string>();
  for (let i = 1; i < p.months.length; i++) monthBefore.set(p.months[i], p.months[i - 1]);
  const entryByMonth = new Map(entries.map((e) => [e.month, e]));
  const journey = [...entries].reverse().map((e) => {
    const prevMonth = monthBefore.get(e.month);
    const prev = prevMonth ? entryByMonth.get(prevMonth) : undefined;
    return { entry: e, move: monthMove(prev, e), xirr: rollingByMonth.get(e.month) ?? null };
  });

  const sipLine = holding.sipAmount && holding.sipDay ? `SIP ₹${holding.sipAmount.toLocaleString("en-IN")} on the ${ordinal(holding.sipDay)}` : null;
  const subtitleParts: React.ReactNode[] = [
    holding.institution,
    holding.symbol ? <span key="sym" className="font-mono text-[12px]">{holding.symbol}</span> : null,
    sipLine,
    entries.length > 0 ? `tracking since ${monthLabel(entries[0].month)}` : "no monthly values recorded yet",
  ].filter(Boolean);

  return (
    <>
      <PageHeader
        eyebrow={`${ASSET_CLASS_LABELS[holding.assetClass as AssetClass]} · ${HOLDING_TYPE_LABELS[holding.type as HoldingType]}`}
        title={holding.name}
        subtitle={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            {subtitleParts.map((part, i) => (
              <span key={i} className="inline-flex items-center gap-x-2 min-w-0">
                {i > 0 && <span className="text-muted">·</span>}
                <span className="min-w-0 truncate">{part}</span>
              </span>
            ))}
            {!holding.isActive && <Badge>Archived</Badge>}
          </span>
        }
        action={
          <>
            <LinkButton href={`/holdings/${holding.id}/edit`} variant="secondary">Edit holding</LinkButton>
            <DangerForm
              action={setHoldingActive.bind(null, conn.profile.id, holding.id, !holding.isActive)}
              confirmText={holding.isActive ? `Archive "${holding.name}"? It will be hidden from new monthly updates; its history is kept.` : `Restore "${holding.name}"?`}
              label={holding.isActive ? "Archive" : "Restore"}
              variant="ghost"
            />
          </>
        }
        figures={
          summary ? (
            <FigureRow>
              <Figure
                label="Value"
                value={<CountUp value={valueNow} format="inrCompact" />}
                hero
                badge={lv && !lv.stale ? <Badge tone="good">Live</Badge> : lv?.stale ? <Badge tone="warn">Last good price</Badge> : undefined}
                delta={dayMove !== null ? { value: dayMove, text: `${inrDelta(dayMove)} (${pctDelta(lv!.dayChangePct!)})` } : undefined}
                sub={
                  lv ? (
                    <span className="tnum">
                      {inrPrecise(lv.price)}
                      {lv.priceDate ? ` · ${dateShort(lv.priceDate)}` : ""}
                    </span>
                  ) : (
                    <span className="tnum">{inr(summary.value)}</span>
                  )
                }
              />
              <Figure label="Invested" value={<CountUp value={summary.invested} format="inrCompact" />} sub={<span className="tnum">{inr(summary.invested)}</span>} />
              <Figure
                label="Gain since purchase"
                value={gainNow === null ? "—" : <CountUp value={gainNow} format="inrDelta" />}
                delta={gainPctNow === null ? undefined : { value: gainPctNow, text: pctDelta(gainPctNow) }}
                sub="on cost"
              />
              {summary.xirr === null || summary.returnPct === null ? (
                <Figure
                  label="Return since purchase"
                  value={summary.gainPct === null ? "—" : <CountUp value={summary.gainPct} format="pctDelta" />}
                  sub={summary.monthsTracked < 2 ? "Absolute · returns since tracking unlock next month" : "Absolute, on cost"}
                />
              ) : summary.annualized ? (
                <Figure label="XIRR" value={<CountUp value={summary.xirr * 100} format="pct" />} sub="Annualised · % p.a. since tracking began" />
              ) : (
                <Figure label="Return since tracking" value={<CountUp value={summary.returnPct} format="pctDelta" />} sub="On the money put in · XIRR after 1 year" />
              )}
              <Figure label="Weight" value={<CountUp value={summary.weightPct} format="pct" />} sub="of the whole portfolio" />
              <Figure
                label="This month"
                value={summary.monthChange === null ? "—" : <CountUp value={summary.monthChange} format="inrDelta" />}
                delta={summary.monthChangePct === null ? undefined : { value: summary.monthChangePct, text: pctDelta(summary.monthChangePct) }}
                sub={summary.monthChange === null ? "Needs a previous month" : "Market move only · new money excluded"}
              />
            </FigureRow>
          ) : (
            <p className="text-[13.5px] text-ink-2">
              This holding isn&apos;t part of the latest monthly update{holding.isActive ? "" : " (it's archived)"} — its recorded history is below.
            </p>
          )
        }
      />

      {daily.length > 0 ? (
        <Section label="Daily" title="The last 90 days">
          <Reveal delay={70}>
            <div className="grid gap-x-12 gap-y-10 lg:grid-cols-2 [&>*]:min-w-0">
              <HoldingHistory series={daily} />
              {(drawdown.length >= 8 || peak) && (
                <div className="min-w-0">
                  {drawdown.length >= 8 && <DrawdownChart data={drawdown} />}
                  {peak && (
                    <div className={`space-y-2 ${drawdown.length >= 8 ? "mt-8" : ""}`}>
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="label">90-day high</span>
                        <span className="tnum text-[13px]">
                          {inrPrecise(peak.peakPrice)} <span className="text-muted">· {dateShort(peak.peakDate)}</span>
                        </span>
                      </div>
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="label">Latest price</span>
                        <span className="tnum text-[13px]">
                          {inrPrecise(peak.latestPrice)} <span className="text-muted">· {dateShort(peak.latestDate)}</span>
                        </span>
                      </div>
                      <div className="flex items-baseline justify-between gap-4">
                        <span className="label">vs peak</span>
                        <span className="tnum text-[13px]">
                          {peak.peakPrice > 0 && peak.latestPrice < peak.peakPrice ? (
                            <Delta value={peak.latestPrice - peak.peakPrice} text={pctDelta((peak.latestPrice / peak.peakPrice - 1) * 100)} />
                          ) : (
                            <span className="text-good">at its peak</span>
                          )}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </Reveal>
        </Section>
      ) : (
        <p className="mt-12 text-[13.5px] text-ink-2">Daily history starts after the first capture — check back once today&apos;s values have been recorded.</p>
      )}

      <Section
        label="History"
        title="Monthly journey"
        meta={<span className="font-mono text-[11px] text-muted tnum">{entries.length} month{entries.length === 1 ? "" : "s"} recorded</span>}
      >
        <Reveal delay={140}>
          {entries.length === 0 ? (
            <p className="text-[13.5px] text-ink-2">
              Nothing recorded yet — add this holding&apos;s value in a{" "}
              <Link href="/history" className="text-accent hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                monthly update
              </Link>
              .
            </p>
          ) : (
            <div className="relative overflow-x-auto">
              <table className="w-full text-[13px] tnum min-w-[760px]">
                <thead>
                  <tr className="border-b border-line">
                    <Th>Month</Th>
                    <Th align="right">Invested</Th>
                    <Th align="right">Value</Th>
                    <Th align="right">Units × price</Th>
                    <Th align="right">Market move</Th>
                    <Th align="right">Rolling XIRR</Th>
                  </tr>
                </thead>
                <tbody>
                  {journey.map(({ entry: e, move, xirr }) => (
                    <tr key={e.month} className="border-b border-line last:border-0">
                      <Td>
                        <span className="font-display text-[16px] font-semibold tracking-[-0.01em]">{monthLabel(e.month)}</span>
                      </Td>
                      <Td align="right" className="text-ink-2">{inr(e.invested)}</Td>
                      <Td align="right" className="font-medium">{inr(e.value)}</Td>
                      <Td align="right" className="text-ink-2">
                        {e.units !== null && e.price !== null ? `${e.units.toLocaleString("en-IN")} × ${inrPrecise(e.price)}` : <span className="text-muted">—</span>}
                      </Td>
                      <Td align="right">
                        <Delta value={move} text={move === null ? "—" : inrDelta(move)} />
                      </Td>
                      <Td align="right" className="font-mono text-[12px]">
                        {xirr === null ? <span className="text-muted">—</span> : pct(xirr * 100)}
                      </Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Reveal>
      </Section>

      {fund && fund.rows.length > 0 && (
        <Section
          label="Look-through"
          title="Inside the fund"
          meta={fund.asOf ? <span className="font-mono text-[11px] text-muted">as of {dateShort(fund.asOf)}</span> : undefined}
          action={
            <Link href="/exposure" className="font-medium text-accent hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
              Full look-through
            </Link>
          }
        >
          <Reveal delay={210}>
            <div className="relative overflow-x-auto">
              <table className="w-full text-[13px] min-w-[560px]">
                <thead>
                  <tr className="border-b border-line">
                    <Th>Holding</Th>
                    <Th>Type</Th>
                    <Th align="right">Of the fund</Th>
                    <Th align="right">Your money</Th>
                  </tr>
                </thead>
                <tbody>
                  {fund.rows.slice(0, 15).map((r) => (
                    <tr key={r.key} className="border-b border-line last:border-0">
                      <Td className="font-medium">{r.name}</Td>
                      <Td className="text-ink-2 whitespace-nowrap">{EXPOSURE_KIND_LABELS[r.kind]}</Td>
                      <Td align="right" className="tnum">{pct(r.pctOfFund, 2)}</Td>
                      <Td align="right" className={`tnum ${r.amount < 0 ? "text-bad" : ""}`}>{inr(r.amount)}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {fund.rows.length > 15 && (
              <p className="mt-3 text-[12.5px] text-muted tnum">
                Top 15 of {fund.rows.length} lines — the full split is on the look-through page.
              </p>
            )}
          </Reveal>
        </Section>
      )}
    </>
  );
}
