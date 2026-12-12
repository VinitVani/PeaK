import type { Metadata } from "next";
import Link from "next/link";
import { ContributionChart } from "@/components/charts/contribution-chart";
import { NetWorthChart } from "@/components/charts/net-worth-chart";
import { ReturnsHeatmap } from "@/components/charts/returns-heatmap";
import { WaterfallChart, type WaterfallRow } from "@/components/charts/waterfall-chart";
import { DangerForm } from "@/components/danger-form";
import { IconAlert, IconArrowRight, IconCalendar } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { Button, Delta, Empty, PageHeader, Section, Td, Th } from "@/components/ui";
import { createSnapshot, deleteSnapshot } from "@/lib/actions";
import { readAttribution } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { currentMonth, dateShort, inr, inrDelta, monthLabel, pctDelta } from "@/lib/format";
import { getPortfolio, getSnapshotEntries, listHoldings, listSnapshots } from "@/lib/queries";

export const metadata: Metadata = { title: "History" };

const ERRORS: Record<string, string> = {
  month: "That isn't a valid month — use the YYYY-MM format, e.g. 2026-09.",
  future: "That month hasn't started yet. You can record the current month or any earlier one.",
};

export default async function HistoryPage({ searchParams }: PageProps<"/history">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { err } = await searchParams;
  const snaps = await listSnapshots();
  const holdings = await listHoldings();
  const p = await getPortfolio();
  const byMonth = new Map(p.allSeries.map((s) => [s.month, s]));
  const hasCurrent = snaps.some((s) => s.month === currentMonth());
  const error = typeof err === "string" ? ERRORS[err] : undefined;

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
        subtitle="How your net worth has moved, and the monthly updates behind it. Open a month to enter or correct values."
        action={
          <form action={createSnapshot} className="flex items-center gap-2">
            {/* UI-03 / UI-15 / DATA-05: works as a plain text box too, labelled, no future months */}
            <input
              type="month"
              name="month"
              defaultValue={currentMonth()}
              max={currentMonth()}
              required
              pattern="\d{4}-(0[1-9]|1[0-2])"
              placeholder="YYYY-MM"
              title="Month as YYYY-MM"
              aria-label="Month to open"
              className="h-9"
            />
            <Button type="submit" disabled={holdings.length === 0} variant={hasCurrent ? "secondary" : "primary"}>
              Open month <IconArrowRight />
            </Button>
          </form>
        }
      />

      {error && (
        <p role="alert" className="mb-6 flex items-center gap-2 text-[13px] font-medium text-bad">
          <IconAlert /> {error}
        </p>
      )}

      {holdings.length > 0 && snaps.length > 0 && (
        <Section label="Performance" title="How it has moved">
          {hasHistory ? (
            <Reveal delay={70} className="min-w-0 space-y-12">
              <NetWorthChart series={p.series} />
              <ContributionChart series={p.series} />
            </Reveal>
          ) : (
            <p className="max-w-2xl text-[13.5px] leading-[1.6] text-ink-2">
              <span className="font-medium text-ink">Charts appear after your second complete monthly update.</span> Record{" "}
              {monthLabel(currentMonth())} at month end to unlock them.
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

      {holdings.length === 0 ? (
        <Empty icon={<IconCalendar size={22} />} title="Add holdings first" body="Monthly updates record a value for each holding, so create your holdings before entering a month." />
      ) : snaps.length === 0 ? (
        <Empty icon={<IconCalendar size={22} />} title="No months recorded yet" body="Pick a month above and enter the current value of each holding." />
      ) : (
        <Section label="Monthly updates" title={`${snaps.length} month${snaps.length === 1 ? "" : "s"} recorded`}>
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
                <Th align="right">
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {snaps.map((s, i) => {
                const t = byMonth.get(s.month);
                const prev = byMonth.get(snaps[i + 1]?.month ?? "");
                const change = t && prev ? t.value - prev.value : null;
                const changePct = change !== null && prev && prev.value > 0 ? (change / prev.value) * 100 : null;
                return (
                  <tr key={s.id} className="border-b border-line hover:bg-surface-2 transition-colors">
                    <Td>
                      <div className="min-w-0 max-w-[300px]">
                        <Link
                          href={`/snapshots/${s.month}`}
                          className="font-display text-[16px] font-semibold tracking-[-0.01em] hover:text-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm"
                        >
                          {monthLabel(s.month)}
                        </Link>
                        {s.note && <div className="text-[12px] text-muted mt-0.5 truncate">{s.note}</div>}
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
                    <Td align="right">
                      <div className="flex justify-end items-center gap-1">
                        <Link
                          href={`/snapshots/${s.month}`}
                          className="text-[12.5px] font-medium text-ink-2 hover:text-ink px-2 py-1 rounded-md hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          Edit
                        </Link>
                        <DangerForm action={deleteSnapshot.bind(null, conn.profile.id, s.id)} confirmText={`Delete all values recorded for ${monthLabel(s.month)}?`} label="Delete" variant="ghost" />
                      </div>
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
