import type { Metadata } from "next";
import { IconAlert } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { Badge, ClassDot, Delta, Empty, Figure, FigureRow, PageHeader, Section, Td, Th } from "@/components/ui";
import { pageConn } from "@/lib/db";
import { SOURCE_LABELS, engineReport, type EngineHolding } from "@/lib/engine";
import { dateShort, pct, pctDelta } from "@/lib/format";

export const metadata: Metadata = { title: "Mutual funds" };

/**
 * The engine's view of the mutual fund portfolio: computed in Python from every
 * transaction in the Groww order history. Every rupee figure is the engine's own
 * preformatted *_inr string; this page never formats or recalculates money.
 */
export default async function FundsPage() {
  const conn = await pageConn();
  if (!conn) return null;
  const { profile } = conn;

  const res = await engineReport();

  if (!res.ok) {
    return (
      <>
        <PageHeader eyebrow="Analytics engine" title="Mutual funds" />
        <Empty
          icon={<IconAlert />}
          title="The analytics engine isn't available"
          body={`${res.reason} The engine computes this page from your Groww order history.`}
        />
      </>
    );
  }

  const { source, report } = res.data;

  // The engine reads the real statement whichever profile is open; keep it out of demo profiles.
  if (profile.isDemo && source !== "demo") {
    return (
      <>
        <PageHeader eyebrow="Analytics engine" title="Mutual funds" />
        <Empty
          title="Not shown in a demo profile"
          body={`The engine is reading ${SOURCE_LABELS[source]}. Switch to your own profile to see it.`}
        />
      </>
    );
  }

  const t = report.totals;
  const held = report.holdings.filter((h) => h.value > 0).sort((a, b) => b.value - a.value);
  const redeemed = report.holdings.length - held.length;
  const tax = report.tax;
  const pnlPct = t.absolute_return_pct;

  return (
    <>
      <PageHeader
        eyebrow={`Analytics engine · ${SOURCE_LABELS[source]}`}
        title="Mutual funds"
        subtitle={`Computed from every transaction, priced as of ${dateShort(report.as_of)}.`}
        figures={
          <FigureRow>
            <Figure hero label="Value" value={t.value_inr} />
            <Figure label="Invested" value={t.invested_inr} />
            <Figure
              label="Unrealised P&L"
              value={t.unrealised_pnl_inr}
              delta={pnlPct === null ? undefined : { value: pnlPct, text: pctDelta(pnlPct) }}
              sub={t.value_without_cost_basis > 0 ? `excludes ${t.value_without_cost_basis_inr} with no cost basis` : undefined}
            />
            <Figure
              label="XIRR"
              value={t.portfolio_xirr_pct === null ? "—" : pct(t.portfolio_xirr_pct, 2)}
              sub={
                t.xirr_excludes_value > 0
                  ? `covers ${t.xirr_covers_value_inr}; ${t.xirr_excludes_value_inr} has no history`
                  : "from real transaction dates"
              }
            />
          </FigureRow>
        }
      />

      <Reveal>
        <Section
          label="Holdings"
          title={`${held.length} fund${held.length === 1 ? "" : "s"} held`}
          meta={redeemed > 0 ? `${redeemed} fully redeemed not shown` : undefined}
        >
          <div className="relative overflow-x-auto">
            <table className="w-full text-[13px] min-w-[760px]">
              <thead>
                <tr className="border-b border-line">
                  <Th>Fund</Th>
                  <Th align="right">Value</Th>
                  <Th align="right">Invested</Th>
                  <Th align="right">P&amp;L</Th>
                  <Th align="right">XIRR</Th>
                  <Th align="right">Share</Th>
                </tr>
              </thead>
              <tbody>
                {held.map((h) => (
                  <HoldingRow key={h.name} h={h} />
                ))}
              </tbody>
            </table>
          </div>
        </Section>
      </Reveal>

      <Reveal delay={40}>
        <Section label="Allocation" title="By asset class" meta="share of these funds only">
          <div className="relative overflow-x-auto">
            <table className="w-full text-[13px] min-w-[480px]">
              <thead>
                <tr className="border-b border-line">
                  <Th>Asset class</Th>
                  <Th align="right">Value</Th>
                  <Th align="right">Share</Th>
                </tr>
              </thead>
              <tbody>
                {report.allocation
                  .filter((a) => a.value > 0)
                  .map((a) => (
                    <tr key={a.asset_class} className="border-b border-line">
                      <Td>
                        <span className="inline-flex items-center gap-2 capitalize">
                          <ClassDot assetClass={a.asset_class} />
                          {a.asset_class}
                        </span>
                      </Td>
                      <Td align="right" className="tnum">{a.value_inr}</Td>
                      <Td align="right" className="tnum">{pct(a.actual_pct)}</Td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </Section>
      </Reveal>

      <Reveal delay={80}>
        <Section
          label="Tax"
          title="If you sold everything today"
          meta={<Badge tone="warn">Estimate · verify against current law</Badge>}
        >
          <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-10 gap-y-4 text-[13px]">
            <TaxRow label="Equity long-term gains" value={tax.summary_inr.equity_ltcg_inr} />
            <TaxRow label="Equity short-term gains" value={tax.summary_inr.equity_stcg_inr} />
            <TaxRow label="Estimated equity tax" value={tax.summary_inr.estimated_equity_tax_inr} strong />
            <TaxRow label="Non-equity long-term gains" value={tax.summary_inr.nonequity_ltcg_inr} />
            <TaxRow label="Non-equity short-term gains" value={tax.summary_inr.nonequity_stcg_inr} />
            <TaxRow label="LTCG exemption left this year" value={tax.summary_inr.ltcg_exemption_left_inr} />
          </dl>
          <p className="text-[12px] text-muted mt-4">
            FIFO lots, {tax.basis.finance_act}. Covers {tax.covers_value_inr}
            {tax.excludes_value > 0 ? `; ${tax.excludes_value_inr} is excluded for lack of purchase history` : ""}.
          </p>

          {tax.approaching_long_term.length > 0 && (
            <div className="mt-6">
              <div className="label mb-2">Turning long-term soon</div>
              <ul className="text-[13px] divide-y divide-line border-y border-line">
                {tax.approaching_long_term.map((l) => (
                  <li key={`${l.holding}-${l.lot_date}`} className="flex flex-wrap justify-between gap-2 py-2.5">
                    <span className="min-w-0">
                      {l.holding} <span className="text-muted">· bought {dateShort(l.lot_date)}</span>
                    </span>
                    <span className="tnum text-ink-2">
                      {l.days_to_long_term} day{l.days_to_long_term === 1 ? "" : "s"} · gain {l.unrealised_gain_inr}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Section>
      </Reveal>

      {report.warnings.length > 0 && (
        <Reveal delay={120}>
          <Section label="Notes" title="What these numbers cover">
            <ul className="space-y-2 text-[13px] text-ink-2">
              {report.warnings.map((w) => (
                <li key={w} className="flex items-start gap-2">
                  <span className="text-muted mt-[3px]" aria-hidden>
                    <IconAlert />
                  </span>
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          </Section>
        </Reveal>
      )}
    </>
  );
}

function HoldingRow({ h }: { h: EngineHolding }) {
  return (
    <tr className="border-b border-line">
      <Td>
        <span className="inline-flex items-center gap-2 min-w-0">
          <ClassDot assetClass={h.asset_class} />
          <span className="truncate">{h.name}</span>
        </span>
      </Td>
      <Td align="right" className="tnum">{h.value_inr}</Td>
      <Td align="right" className="tnum">{h.invested_inr ?? <span className="text-muted">no cost basis</span>}</Td>
      <Td align="right" className="tnum">
        {h.unrealised_pnl === null || h.unrealised_pnl_inr === null ? (
          <span className="text-muted">—</span>
        ) : (
          <Delta value={h.unrealised_pnl} text={h.unrealised_pnl_inr} />
        )}
      </Td>
      <Td align="right" className="tnum">
        {h.xirr_pct === null ? <span className="text-muted">—</span> : pct(h.xirr_pct, 1)}
      </Td>
      <Td align="right" className="tnum text-ink-2">{pct(h.pct_of_portfolio)}</Td>
    </tr>
  );
}

function TaxRow({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-line pb-2">
      <dt className="text-ink-2">{label}</dt>
      <dd className={`tnum ${strong ? "font-semibold" : ""}`}>{value}</dd>
    </div>
  );
}
