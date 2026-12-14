import Link from "next/link";
import { GrowwUploadForm } from "@/components/groww-upload-form";
import { IconAlert } from "@/components/icons";
import { Button, LinkButton, Section } from "@/components/ui";
import { syncGrowwAction } from "@/lib/actions";
import type { Db } from "@/lib/db";
import { engineGrowwMonthly } from "@/lib/engine";
import { monthLabel } from "@/lib/format";
import { planSync } from "@/lib/groww-sync";
import { HOLDING_TYPE_LABELS, type HoldingType } from "@/lib/types";

/** Shown in place of the sync when it can't run, so the Sync from Groww button never leads nowhere. */
export function GrowwSyncUnavailable({ reason }: { reason: string }) {
  return (
    <Section label="Groww" title="Sync from Groww" action={<LinkButton href="/portfolio#groww-sync" variant="secondary">Check again</LinkButton>}>
      <p className="flex items-start gap-2 text-[13px] text-ink-2 max-w-2xl">
        <IconAlert /> <span>{reason}</span>
      </p>
    </Section>
  );
}

/** Preview-then-apply sync of the engine's Groww data into this profile. */
export async function GrowwSyncSection({ db, profileId, preview, loaded }: { db: Db; profileId: string; preview: boolean; loaded: boolean }) {
  if (!preview || !loaded) {
    return (
      <Section label="Groww" title="Sync from Groww">
        <div className="space-y-5 text-[13px] text-ink-2 max-w-2xl">
          <p>
            After you buy or sell, download fresh reports from Groww&apos;s Reports page as Excel and upload them here: the{" "}
            <span className="text-ink">Mutual Funds order history</span>, the <span className="text-ink">Stocks order history</span> and the{" "}
            <span className="text-ink">Stocks holdings statement</span>. Choose a start date before your first investment, and keep the file
            names Groww gives them.
          </p>
          <GrowwUploadForm profileId={profileId} />
          <p className="text-muted">
            The files are checked before they replace anything, and you see exactly what would change before anything is written to this
            profile.{" "}
            {loaded && (
              <>
                No new reports?{" "}
                <Link href="/portfolio?sync=preview#groww-sync" className="font-medium text-accent hover:underline rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                  Preview a sync from the reports already loaded
                </Link>
              </>
            )}
          </p>
        </div>
      </Section>
    );
  }

  const res = await engineGrowwMonthly();
  if (!res.ok) {
    return (
      <Section label="Groww" title="Sync from Groww">
        <p className="flex items-center gap-2 text-[13px] text-bad"><IconAlert /> {res.reason}</p>
      </Section>
    );
  }

  const plan = planSync(db, res.data);
  const funds = (kind: "mf" | "stock") => res.data.funds.filter((f) => f.kind === kind);
  const soldNew = plan.toCreate.filter((f) => !f.held).length;
  const span = plan.months.length ? `${monthLabel(plan.months[0])} to ${monthLabel(plan.months.at(-1)!)}` : "";
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

  return (
    <Section label="Groww" title="Review the sync" meta="nothing is written until you apply it">
      <form action={syncGrowwAction} className="space-y-6 text-[13px]">
        <input type="hidden" name="profileId" value={profileId} />

        <div>
          <div className="label mb-2">Holdings</div>
          <ul className="space-y-1.5 text-ink-2">
            <li>
              From Groww: {plural(funds("mf").length, "mutual fund")} and {plural(funds("stock").length, "stock")}
              {plan.toCreate.length > 0 && <> ({plan.toCreate.length} new{soldNew > 0 ? `, ${soldNew} of them already sold and kept for history` : ""})</>}.
            </li>
            {plan.toRemove.length > 0 && (
              <li>
                <span className="text-ink">Removes {plural(plan.toRemove.length, "holding")} that don&apos;t come from Groww</span>, with all their history:{" "}
                {plan.toRemove.map((r) => `${r.name} (${HOLDING_TYPE_LABELS[r.type as HoldingType] ?? r.type})`).join(", ")}.
              </li>
            )}
          </ul>
        </div>

        <div>
          <div className="label mb-2">Monthly history</div>
          <ul className="space-y-1.5 text-ink-2">
            <li>
              Writes {plural(plan.months.length, "month")} ({span}) calculated from your Groww reports
              {plan.monthsCreated.length > 0 && <>, {plan.monthsCreated.length} of them new</>}.
            </li>
            {plan.replacedEntries > 0 && <li>Replaces {plural(plan.replacedEntries, "figure")} entered by hand.</li>}
            {plan.monthsRemoved.length > 0 && (
              <li>Removes {plan.monthsRemoved.map(monthLabel).join(", ")}: nothing in them comes from Groww.</li>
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
