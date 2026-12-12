import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DangerForm } from "@/components/danger-form";
import { Card, PageHeader } from "@/components/ui";
import { deleteHolding } from "@/lib/actions";
import { pageConn } from "@/lib/db";
import { getHolding } from "@/lib/queries";
import { HOLDING_TYPE_LABELS, type AssetClass, type HoldingType, type PriceSource } from "@/lib/types";
import { HoldingForm } from "../../holding-form";

export const metadata: Metadata = { title: "Edit holding" };

export default async function EditHoldingPage({ params }: PageProps<"/holdings/[id]/edit">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { id } = await params;
  const holdingId = Number(id);
  if (!Number.isInteger(holdingId)) notFound();
  const holding = await getHolding(holdingId);
  if (!holding) notFound();

  return (
    <>
      <PageHeader eyebrow={HOLDING_TYPE_LABELS[holding.type as HoldingType]} title={holding.name} subtitle="Edit holding details" />
      <Card className="max-w-4xl">
        <HoldingForm
          profileId={conn.profile.id}
          initial={{
            id: holding.id,
            name: holding.name,
            type: holding.type as HoldingType,
            assetClass: holding.assetClass as AssetClass,
            institution: holding.institution,
            notes: holding.notes,
            symbol: holding.symbol,
            priceSource: holding.priceSource as PriceSource | null,
            sipAmount: holding.sipAmount,
            sipDay: holding.sipDay,
          }}
        />
      </Card>
      <Card className="max-w-4xl mt-12">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-[14px] font-semibold">Delete this holding</h3>
            <p className="text-[12.5px] text-ink-2 mt-1">Removes it and every monthly value recorded for it. Prefer archiving to keep history.</p>
          </div>
          <DangerForm
            action={deleteHolding.bind(null, conn.profile.id, holding.id)}
            confirmText={`Permanently delete "${holding.name}" and all its history? This cannot be undone.`}
            label="Delete holding"
          />
        </div>
      </Card>
    </>
  );
}
