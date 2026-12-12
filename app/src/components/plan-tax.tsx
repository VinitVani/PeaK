import Link from "next/link";
import { CountUp } from "@/components/motion";
import { Delta, Figure, FigureRow, Td, Th } from "@/components/ui";
import { inr, inrCompact, inrDelta } from "@/lib/format";
import { TAX_RULES, type TaxView } from "@/lib/tax";

/**
 * The tax lens for the Planning desk: statement figures for unrealized ST/LT gains,
 * the estimated bill if everything were sold today, and the LTCG harvesting headroom —
 * then a ruled table splitting each holding into its short- and long-term buckets.
 * Renders Section CONTENT only; the /plan page provides the Section wrapper.
 * Every number comes from lib/tax's FIFO reconstruction; this file only lays it out.
 */
export function PlanTax({ view, today }: { view: TaxView; today: string }) {
  const { totals } = view;
  // Indian financial year: April–March. The FY that `today` falls in ends next March
  // when we're past April, this March otherwise — the harvesting deadline.
  const fyEndYear = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) + 1 : Number(today.slice(0, 4));

  const disclaimer = (
    <p className="mt-4 font-mono text-[11px] text-muted leading-relaxed">
      Estimate only · {TAX_RULES.asOf} · listed equity only · FIFO lots from your monthly units · not tax advice.
    </p>
  );

  if (view.rows.length === 0) {
    return (
      <div>
        <p className="text-[13.5px] text-ink-2 leading-relaxed">No listed-equity holdings with a complete units record yet.</p>
        {disclaimer}
      </div>
    );
  }

  const rows = [...view.rows].sort((a, b) => b.stGain + b.ltGain - (a.stGain + a.ltGain));
  const harvestable = Math.min(totals.exemptionHeadroom, totals.ltGain);

  return (
    <div>
      <FigureRow>
        <Figure label="Short-term gain" value={<CountUp value={totals.stGain} format="inrDelta" />} />
        <Figure label="Long-term gain" value={<CountUp value={totals.ltGain} format="inrDelta" />} />
        <Figure
          label="Tax if sold today"
          value={<CountUp value={totals.estTax} format="inr" />}
          sub={`${TAX_RULES.equityStRatePct}% ST · ${TAX_RULES.equityLtRatePct}% LT after exemption`}
        />
        <Figure
          label="Exemption headroom"
          value={<CountUp value={totals.exemptionHeadroom} format="inr" />}
          sub={`of ${inrCompact(TAX_RULES.ltExemptionPerYear)} LTCG free this FY`}
        />
      </FigureRow>

      {totals.exemptionHeadroom > 0 && totals.ltGain > 0 && (
        <p className="mt-6 text-[13.5px] text-ink-2 leading-relaxed">
          Realising up to {inr(harvestable)} of long-term gains this financial year — before April {fyEndYear} — stays inside the exemption.
        </p>
      )}

      <div className="mt-6 overflow-x-auto">
        <table className="w-full text-[13px] min-w-[720px]">
          <thead>
            <tr className="border-b border-line">
              <Th>Holding</Th>
              <Th align="right">ST value</Th>
              <Th align="right">ST gain</Th>
              <Th align="right">LT value</Th>
              <Th align="right">LT gain</Th>
              <Th align="right">
                <span className="sr-only">Long-term status</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.holdingId} className="border-b border-line hover:bg-surface-2 transition-colors">
                <Td>
                  <div className="min-w-0 max-w-[300px] truncate">
                    <Link
                      href={`/holdings/${r.holdingId}`}
                      className="font-medium hover:text-accent transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-sm"
                    >
                      {r.name}
                    </Link>
                  </div>
                </Td>
                <Td align="right" className="tnum">
                  {r.stValue > 0 ? inr(r.stValue) : <span className="text-muted">—</span>}
                </Td>
                <Td align="right" className="tnum">
                  {r.stValue > 0 ? <Delta value={r.stGain} text={inrDelta(r.stGain)} /> : <span className="text-muted">—</span>}
                </Td>
                <Td align="right" className="tnum">
                  {r.ltValue > 0 ? inr(r.ltValue) : <span className="text-muted">—</span>}
                </Td>
                <Td align="right" className="tnum">
                  {r.ltValue > 0 ? <Delta value={r.ltGain} text={inrDelta(r.ltGain)} /> : <span className="text-muted">—</span>}
                </Td>
                <Td align="right" className="font-mono text-[11px] text-muted whitespace-nowrap">
                  {r.monthsToLongTerm !== null ? (r.monthsToLongTerm === 0 ? "LT this month" : `LT in ${r.monthsToLongTerm}mo`) : "all long-term"}
                </Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {view.excluded.length > 0 && (
        <p className="mt-4 text-[12px] text-muted leading-relaxed">
          Outside this estimate: {view.excluded.join(", ")} — debt is taxed at your slab, gold and exempt wrappers have their own rules.
        </p>
      )}

      {disclaimer}
    </div>
  );
}
