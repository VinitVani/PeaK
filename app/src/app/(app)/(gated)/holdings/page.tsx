import type { Metadata } from "next";
import Link from "next/link";
import { DangerForm } from "@/components/danger-form";
import { IconBriefcase, IconLink, IconPlus } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { Badge, ClassDot, Empty, LinkButton, PageHeader, Section, Td, Th } from "@/components/ui";
import { setHoldingActive } from "@/lib/actions";
import { pageConn } from "@/lib/db";
import { inr, ordinal, pct } from "@/lib/format";
import { getPortfolio, listHoldings } from "@/lib/queries";
import { ASSET_CLASSES, ASSET_CLASS_LABELS, HOLDING_TYPE_LABELS, type AssetClass, type HoldingType } from "@/lib/types";

export const metadata: Metadata = { title: "Holdings" };

export default async function HoldingsPage({ searchParams }: PageProps<"/holdings">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { relinked } = await searchParams;
  const all = await listHoldings(true);
  const active = all.filter((h) => h.isActive);
  const archived = all.filter((h) => !h.isActive);
  const linked = active.filter((h) => h.priceSource).length;

  // Latest recorded value per holding, for the class subtotals in the register.
  const portfolio = await getPortfolio();
  const valueById = new Map(portfolio.holdings.map((s) => [s.id, s.value]));
  const totalValue = portfolio.totalValue;

  return (
    <>
      <PageHeader
        eyebrow="Accounts & investments"
        title="Holdings"
        subtitle={`${active.length} active · ${linked} linked to live prices${archived.length ? ` · ${archived.length} archived` : ""}`}
        action={
          <LinkButton href="/holdings/new">
            <IconPlus /> Add holding
          </LinkButton>
        }
      />

      {/* DAILY-10: the daily history was priced with the old ticker, so it was cleared. */}
      {relinked && (
        <p className="mb-6 text-[13px] text-ink-2 leading-relaxed">
          That holding now tracks a different ticker, so its daily price history was cleared — the old prices belonged to the previous instrument. Use{" "}
          <Link href="/settings" className="underline underline-offset-2 hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm">
            Rebuild 90-day history
          </Link>{" "}
          in Settings to reconstruct it.
        </p>
      )}

      {all.length === 0 ? (
        <Empty
          icon={<IconBriefcase size={22} />}
          title="No holdings yet"
          body="Add your bank accounts, mutual funds, stocks, bonds, PPF, EPF and NPS. Each one becomes a row in your monthly update."
          action={
            <LinkButton href="/holdings/new">
              <IconPlus /> Add first holding
            </LinkButton>
          }
        />
      ) : (
        <Reveal>
          <HoldingTable rows={active} profileId={conn.profile.id} valueById={valueById} totalValue={totalValue} />
        </Reveal>
      )}

      {archived.length > 0 && (
        <Section label="Kept for history" title="Archived" meta="Hidden from monthly updates · history is kept">
          <Reveal delay={60}>
            <HoldingTable rows={archived} profileId={conn.profile.id} valueById={valueById} totalValue={totalValue} />
          </Reveal>
        </Section>
      )}
    </>
  );
}

function HoldingTable({
  rows,
  profileId,
  valueById,
  totalValue,
}: {
  rows: Awaited<ReturnType<typeof listHoldings>>;
  profileId: string;
  valueById: Map<number, number>;
  totalValue: number;
}) {
  // The register is grouped by asset class; within a class, rows keep their sort (by name).
  const groups = ASSET_CLASSES.map((c) => ({ assetClass: c, rows: rows.filter((h) => h.assetClass === c) })).filter((g) => g.rows.length > 0);

  return (
    <div className="relative overflow-x-auto">
      <table className="w-full text-[13px] min-w-[800px]">
        <thead>
          <tr className="border-b border-line">
            <Th>Name</Th>
            <Th>Type</Th>
            <Th>Institution</Th>
            <Th>Live price</Th>
            <Th align="right">
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        {groups.map((g) => {
          const subtotal = g.rows.reduce((sum, h) => sum + (valueById.get(h.id) ?? 0), 0);
          return (
            <tbody key={g.assetClass}>
              <tr className="bg-surface-2 border-b border-line">
                <td colSpan={3} className="py-2 px-3 pl-5 sm:pl-6">
                  <span className="inline-flex items-center gap-2">
                    <ClassDot assetClass={g.assetClass} />
                    <span className="label">{ASSET_CLASS_LABELS[g.assetClass as AssetClass]}</span>
                  </span>
                </td>
                <td colSpan={2} className="py-2 px-3 pr-5 sm:pr-6 text-right tnum text-[12.5px]">
                  {totalValue > 0 && subtotal > 0 ? (
                    <>
                      <span className="font-medium">{inr(subtotal)}</span>
                      <span className="text-muted"> · {pct((subtotal / totalValue) * 100)}</span>
                    </>
                  ) : null}
                </td>
              </tr>
              {g.rows.map((h) => (
                <tr key={h.id} className="border-b border-line hover:bg-surface-2 transition-colors">
                  <Td>
                    <div className="min-w-0 max-w-[320px]">
                      <Link
                        href={`/holdings/${h.id}`}
                        className="font-medium hover:text-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm"
                      >
                        {h.name}
                      </Link>
                      {(h.notes || h.sipAmount) && (
                        <div className="text-[12px] text-muted mt-0.5 truncate">
                          {[h.sipAmount && h.sipDay ? `SIP ₹${h.sipAmount.toLocaleString("en-IN")} on the ${ordinal(h.sipDay)}` : null, h.notes].filter(Boolean).join(" · ")}
                        </div>
                      )}
                    </div>
                  </Td>
                  {/* Asset class lives on the group header row — repeating it per row is noise. */}
                  <Td className="text-ink-2">{HOLDING_TYPE_LABELS[h.type as HoldingType]}</Td>
                  <Td className="text-ink-2">{h.institution ?? <span className="text-muted">—</span>}</Td>
                  <Td>
                    {h.priceSource === "gold_spot" ? (
                      <Badge tone="accent">Gold spot</Badge>
                    ) : h.priceSource ? (
                      <span className="inline-flex items-center gap-1.5 text-[12px] font-mono text-ink-2">
                        <IconLink className="text-accent" />
                        {h.symbol}
                      </span>
                    ) : (
                      <span className="text-muted">—</span>
                    )}
                  </Td>
                  <Td align="right">
                    <div className="flex justify-end items-center gap-1">
                      <Link
                        href={`/holdings/${h.id}/edit`}
                        className="text-[12.5px] font-medium text-ink-2 hover:text-ink px-2 py-1 rounded-md hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        Edit
                      </Link>
                      <DangerForm
                        action={setHoldingActive.bind(null, profileId, h.id, !h.isActive)}
                        confirmText={h.isActive ? `Archive "${h.name}"? It will be hidden from new monthly updates; its history is kept.` : `Restore "${h.name}"?`}
                        label={h.isActive ? "Archive" : "Restore"}
                        variant="ghost"
                      />
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}
