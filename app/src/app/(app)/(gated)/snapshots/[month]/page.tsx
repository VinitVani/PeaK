import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { IconCalendar } from "@/components/icons";
import { Empty, LinkButton, PageHeader } from "@/components/ui";
import { pageConn } from "@/lib/db";
import { currentMonth, isValidMonth, monthLabel } from "@/lib/format";
import { getPreviousSnapshotEntries, getSnapshotByMonth, getSnapshotEntries, listHoldings } from "@/lib/queries";
import type { AssetClass, HoldingType } from "@/lib/types";
import { SnapshotForm, type SnapshotRow } from "./snapshot-form";

export const metadata: Metadata = { title: "Monthly update" };

export default async function SnapshotMonthPage({ params }: PageProps<"/snapshots/[month]">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { month } = await params;
  if (!isValidMonth(month)) notFound();

  // DATA-05: months that haven't started can't be recorded.
  if (month > currentMonth()) {
    return (
      <>
        <PageHeader eyebrow="Monthly update" title={monthLabel(month)} />
        <Empty
          icon={<IconCalendar size={22} />}
          title="That month hasn't started yet"
          body="You can record the current month or any earlier one."
          action={<LinkButton href={`/snapshots/${currentMonth()}`}>Open {monthLabel(currentMonth())}</LinkButton>}
        />
      </>
    );
  }

  const holdings = await listHoldings();
  const existing = await getSnapshotByMonth(month);
  const entries = existing ? await getSnapshotEntries(existing.id) : [];
  const prev = await getPreviousSnapshotEntries(month);

  const byHolding = new Map(entries.map((e) => [e.holdingId, e]));
  const prevByHolding = new Map(prev.entries.map((e) => [e.holdingId, e]));

  const rows: SnapshotRow[] = holdings.map((h) => {
    const cur = byHolding.get(h.id);
    const last = prevByHolding.get(h.id);
    // An existing month shows exactly what was saved (blank = skipped); a new month prefills from the last one.
    const src = existing ? cur : last;
    return {
      id: h.id,
      name: h.name,
      type: h.type as HoldingType,
      assetClass: h.assetClass as AssetClass,
      institution: h.institution,
      invested: src?.invested ?? null,
      value: src?.value ?? null,
      units: src?.units ?? null,
      price: src?.price ?? null,
      prevValue: last?.value ?? null,
      prevInvested: last?.invested ?? null,
      prefilled: !existing && !!last,
      linked: !!h.priceSource,
    };
  });

  return (
    <>
      <PageHeader
        eyebrow="Monthly update"
        title={monthLabel(month)}
        subtitle={
          existing
            ? "Editing saved values."
            : prev.snapshot
              ? `New month — prefilled from ${monthLabel(prev.snapshot.month)}. Update what changed and save.`
              : "Your first snapshot. Enter the current value of each holding."
        }
      />
      <SnapshotForm profileId={conn.profile.id} month={month} rows={rows} note={existing?.note ?? ""} />
    </>
  );
}
