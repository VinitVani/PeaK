import type { Metadata } from "next";
import { ContributionChart } from "@/components/charts/contribution-chart";
import { NetWorthChart } from "@/components/charts/net-worth-chart";
import { ReturnsHeatmap } from "@/components/charts/returns-heatmap";
import { WaterfallChart, type WaterfallRow } from "@/components/charts/waterfall-chart";
import { IconCalendar } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { Delta, Empty, PageHeader, Section, Td, Th } from "@/components/ui";
import { readAttribution } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { dateShort, inr, inrDelta, monthLabel, pctDelta } from "@/lib/format";
import { getPortfolio, getSnapshotEntries, listHoldings, listSnapshots } from "@/lib/queries";

export const metadata: Metadata = { title: "History" };

export default async function HistoryPage() {
  const conn = await pageConn();
  if (!conn) return null;
  const snaps = await listSnapshots();
  const holdings = await listHoldings();
  const p = await getPortfolio();
  const byMonth = new Map(p.allSeries.map((s) => [s.month, s]));

  // Charts start at the first complete month (see Portfolio.series).
  const hasHistory = p.series.length >= 2;
  // Each month's market move as a % of the previous month-end value; the first month anchors the grid.
  const heatmapCells = p.series.map((s, i) => {
    if (i === 0) return { month: s.month, pct: null };
    const prevValue = p.series[i - 1].value;
    return { month: s.month, pct: prevValue > 0 && s.marketGain !== null ? (s.marketGain / prevValue) * 100 : null };
  });
  const showHeatmap = p.series.length >= 3;
  // This month's move by holding, from the daily ledger (market movement only).
  const monthAttr = readAttribution(conn.db, "month", "1M", 30);
  const attrSorted = [...monthAttr.rows].sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
  const attrTop = attrSorted.filter((r) => Math.abs(r.change) >= 1).slice(0, 8);
  const attrRest = attrSorted.filter((r) => !attrTop.includes(r)).reduce((s, r) => s + r.change, 0);
  const waterfallRows: WaterfallRow[] = attrTop.map((r) => ({ name: r.name, change: r.change }));
  if (Math.abs(attrRest) >= 0.5) waterfallRows.push({ name: "Everything else", change: attrRest });
  const showWaterfall = Boolean(monthAttr.from && monthAttr.to && waterfallRows.length > 0);

  // How many holdings each month actually recorded (blank values are skipped rows).
  const covered = new Map(await Promise.all(snaps.map(async (s) => [s.id, (await getSnapshotEntries(s.id)).length] as const)));

  return (
    <>
      <PageHeader
        eyebrow="History"
        title="History"
        subtitle="How your net worth has moved, month by month — calculated from your Groww reports."
      />


      {holdings.length > 0 && snaps.length > 0 && (
        <Section label="Performance" title="How it has moved">
          {hasHistory ? (
            <Reveal delay={70} className="min-w-0 space-y-12">
              <NetWorthChart series={p.series} />
              <ContributionChart series={p.series} />
            </Reveal>
          ) : (
            <p className="max-w-2xl text-[13.5px] leading-[1.6] text-ink-2">
              <span className="font-medium text-ink">Charts appear once there are two months of history.</span> They fill in as your Groww reports cover more months.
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
      )}

      {holdings.length === 0 || snaps.length === 0 ? (
        <Empty icon={<IconCalendar size={22} />} title="No history yet" body="Sync your Groww reports from Portfolio; every month is then calculated for you." />
      ) : (
        <Section label="Months" title={`${snaps.length} month${snaps.length === 1 ? "" : "s"}`}>
        <Reveal>
        <div className="relative overflow-x-auto">
          <table className="w-full text-[13px] tnum min-w-[700px]">
            <thead>
              <tr className="border-b border-line">
                <Th>Month</Th>
                <Th align="right">Invested</Th>
                <Th align="right">Net worth</Th>
                <Th align="right">Change</Th>
                <Th align="right">Holdings</Th>
              </tr>
            </thead>
            <tbody>
              {snaps.map((s, i) => {
                const t = byMonth.get(s.month);
                const prev = byMonth.get(snaps[i + 1]?.month ?? "");
                const change = t && prev ? t.value - prev.value : null;
                const changePct = change !== null && prev && prev.value > 0 ? (change / prev.value) * 100 : null;
                return (
                  <tr key={s.id} className="border-b border-line">
                    <Td>
                      <div className="min-w-0 max-w-[300px]">
                        <span className="font-display text-[16px] font-semibold tracking-[-0.01em]">{monthLabel(s.month)}</span>
                      </div>
                    </Td>
                    <Td align="right" className="text-ink-2">
                      {t ? inr(t.invested) : "—"}
                    </Td>
                    <Td align="right" className="font-medium">
                      {t ? inr(t.value) : "—"}
                    </Td>
                    <Td align="right">
                      <Delta value={change} text={change === null ? "—" : `${inrDelta(change)} (${pctDelta(changePct ?? 0)})`} />
                    </Td>
                    <Td align="right" className="text-ink-2">
                      {covered.get(s.id) ?? 0}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </Reveal>
        </Section>
      )}
    </>
  );
}
