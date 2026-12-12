import { IconAlert } from "@/components/icons";
import { Button, LinkButton, Section } from "@/components/ui";
import { syncGrowwAction } from "@/lib/actions";
import type { Db } from "@/lib/db";
import { engineGrowwMonthly } from "@/lib/engine";
import { currentMonth, monthLabel } from "@/lib/format";
import { planSync } from "@/lib/groww-sync";

/** Preview-then-apply sync of the engine's Groww figures into this profile. */
export async function GrowwSyncSection({ db, profileId, preview }: { db: Db; profileId: string; preview: boolean }) {
  if (!preview) {
    return (
      <Section label="Groww" title="Sync your Groww mutual funds" action={<LinkButton href="/portfolio?sync=preview#groww-sync" variant="secondary">Prepare sync</LinkButton>}>
        <p className="text-[13px] text-ink-2 max-w-2xl">
          Reads your latest Groww order history and updates these holdings and their monthly history from it. You&apos;ll see exactly what
          changes before anything is written.
        </p>
      </Section>
    );
  }

  const res = await engineGrowwMonthly();
  if (!res.ok) {
    return (
      <Section label="Groww" title="Sync your Groww mutual funds">
        <p className="flex items-center gap-2 text-[13px] text-bad"><IconAlert /> {res.reason}</p>
      </Section>
    );
  }

  const plan = planSync(db, res.data, currentMonth());
  const heldNew = plan.toCreate.filter((f) => f.held);
  const redeemedNew = plan.toCreate.filter((f) => !f.held);
  const span = (months: string[]) => (months.length === 1 ? monthLabel(months[0]) : `${monthLabel(months[0])} to ${monthLabel(months.at(-1)!)}`);

  return (
    <Section label="Groww" title="Review the sync" meta="nothing is written until you apply it">
      <form action={syncGrowwAction} className="space-y-6 text-[13px]">
        <input type="hidden" name="profileId" value={profileId} />

        <div>
          <div className="label mb-2">Funds</div>
          <ul className="space-y-1.5 text-ink-2">
            {plan.matched.map((m) => (
              <li key={m.fund.amfi_code}>Update <span className="text-ink">{m.name}</span>, already in your holdings</li>
            ))}
            {heldNew.map((f) => (
              <li key={f.amfi_code} className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <span>Add <span className="text-ink">{f.name}</span></span>
                {plan.linkCandidates.length > 0 && (
                  <select name={`link_${f.amfi_code}`} defaultValue="new" className="h-8 rounded-md border border-line-strong bg-surface px-2 text-[12.5px]" aria-label={`How to add ${f.name}`}>
                    <option value="new">as a new holding</option>
                    {plan.linkCandidates.map((c) => (
                      <option key={c.holdingId} value={c.holdingId}>same fund as your &ldquo;{c.name}&rdquo;</option>
                    ))}
                  </select>
                )}
              </li>
            ))}
            {redeemedNew.map((f) => (
              <li key={f.amfi_code}>Add <span className="text-ink">{f.name}</span> as archived (fully redeemed), for history only</li>
            ))}
          </ul>
        </div>

        <div>
          <div className="label mb-2">Monthly history</div>
          <ul className="space-y-1.5 text-ink-2">
            {plan.monthsUpdated.length > 0 && (
              <li>
                Update {span(plan.monthsUpdated)} with Groww figures
                {plan.replacedEntries > 0 && <> (replaces {plan.replacedEntries} figure{plan.replacedEntries === 1 ? "" : "s"} you entered by hand)</>}. Your other holdings in those months don&apos;t change.
              </li>
            )}
            {plan.monthsGrowwOnly.length > 0 && (
              <li>
                Create {plan.monthsGrowwOnly.length} month{plan.monthsGrowwOnly.length === 1 ? "" : "s"} ({span(plan.monthsGrowwOnly)}) holding{" "}
                <span className="text-ink">Groww funds only</span>. Net worth for those months leaves out your other holdings.
              </li>
            )}
            {plan.current?.create && (
              <li>
                Create {monthLabel(plan.current.month)} with Groww funds at today&apos;s figures
                {plan.current.carryFrom ? `, carrying your ${plan.current.carried} other holding${plan.current.carried === 1 ? "" : "s"} forward unchanged from ${monthLabel(plan.current.carryFrom)}` : ""}.
              </li>
            )}
            {plan.current && !plan.current.create && <li>Update {monthLabel(plan.current.month)} with today&apos;s Groww figures.</li>}
            {plan.monthsSkipped.length > 0 && (
              <li>Leave {plan.monthsSkipped.map(monthLabel).join(", ")} alone: you have no monthly update there, and creating one would drop your other holdings from it.</li>
            )}
          </ul>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button type="submit">Apply sync</Button>
          <LinkButton href="/portfolio" variant="ghost">Cancel</LinkButton>
        </div>
      </form>
    </Section>
  );
}
