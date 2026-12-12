import fs from "node:fs";
import os from "node:os";
import type { Metadata } from "next";
import { count } from "drizzle-orm";
import { ChangePasswordForm } from "@/components/change-password-form";
import { DangerForm } from "@/components/danger-form";
import { IconAlert, IconCheck, IconLock } from "@/components/icons";
import { CountUp, Reveal } from "@/components/motion";
import { NewProfileForm } from "@/components/new-profile-form";
import { Badge, Button, Field, PageHeader, Section } from "@/components/ui";
import { changePinAction, deleteProfileAction, renameProfileAction, switchProfile } from "@/lib/actions";
import { hasPin, isUnlocked, requiresPin } from "@/lib/auth";
import { dbForProfile, holdings, snapshots } from "@/lib/db";
import { dateShort } from "@/lib/format";
import { getActiveProfile, listProfiles, profilePath } from "@/lib/profiles";

export const metadata: Metadata = { title: "Profiles" };

function fmtBytes(n: number) {
  return n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const PIN_MSG: Record<string, { ok: boolean; text: string }> = {
  ok: { ok: true, text: "PIN updated." },
  invalid: { ok: false, text: "PIN must be 4–6 digits and both entries must match." },
  mismatch: { ok: false, text: "PINs don't match." },
  wrong: { ok: false, text: "Current PIN is incorrect." },
  demo: { ok: false, text: "Demo profiles don't use a PIN." },
};

const ERR_MSG: Record<string, string> = {
  locked: "That profile is locked. Switch to it and enter its PIN before renaming or deleting it.",
  name: "A profile name can't be empty.",
  unknown: "That profile no longer exists.",
  last: "You can't delete the only profile.",
};

export default async function ProfilesPage({ searchParams }: PageProps<"/profiles">) {
  const { saved, new: isNew, pin, s: waitSeconds, err, notice } = await searchParams;
  const profiles = listProfiles();
  const active = await getActiveProfile();
  const pinMsg =
    pin === "wait" ? { ok: false, text: `Too many wrong PINs. Try again in ${typeof waitSeconds === "string" ? waitSeconds : "a few"}s.` } : typeof pin === "string" ? PIN_MSG[pin] : undefined;
  const errMsg = typeof err === "string" ? ERR_MSG[err] : undefined;

  const rows = await Promise.all(
    profiles.map(async (p) => {
      const open = !requiresPin(p) || (await isUnlocked(p));
      let h: number | null = null;
      let s: number | null = null;
      if (open) {
        const { db } = dbForProfile(p);
        h = db.select({ n: count() }).from(holdings).get()?.n ?? 0;
        s = db.select({ n: count() }).from(snapshots).get()?.n ?? 0;
      }
      const file = profilePath(p);
      const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
      // UI-13: show the real location (honours PEAK_DATA_DIR), with the home folder abbreviated.
      const displayPath = file.startsWith(os.homedir()) ? `~${file.slice(os.homedir().length)}` : file;
      return { ...p, open, holdings: h, snapshots: s, size, displayPath };
    }),
  );

  return (
    <>
      <PageHeader eyebrow="Workspace" title="Profiles" subtitle="Each profile is a completely separate portfolio with its own database file. Real profiles are PIN-protected; demo profiles are not." />
      {notice === "switched" && (
        <p role="alert" className="mb-5 flex items-start gap-2 text-[13px] font-medium text-warn bg-warn-bg px-3 py-2 rounded-lg">
          <IconAlert className="mt-0.5 shrink-0" /> That change wasn&apos;t saved: the active profile was switched in another tab. Switch back to the profile you were editing and try again.
        </p>
      )}
      {saved && (
        <p className="mb-5 inline-flex items-center gap-2 text-[13px] font-medium text-good bg-good-bg px-3 py-2 rounded-lg">
          <IconCheck /> Profile updated.
        </p>
      )}
      {errMsg && (
        <p role="alert" className="mb-5 flex items-center gap-2 text-[13px] font-medium text-bad bg-bad-bg px-3 py-2 rounded-lg">
          <IconAlert /> {errMsg}
        </p>
      )}
      {pinMsg && (
        <p role="status" className={`mb-5 inline-flex items-center gap-2 text-[13px] font-medium px-3 py-2 rounded-lg ${pinMsg.ok ? "text-good bg-good-bg" : "text-bad bg-bad-bg"}`}>
          {pinMsg.ok ? <IconCheck /> : <IconAlert />} {pinMsg.text}
        </p>
      )}

      <Reveal>
      <ul className="divide-y divide-line">
        {rows.map((p) => {
          const isActive = p.id === active.id;
          return (
            <li key={p.id} className="py-6 first:pt-0">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h2 className="font-display text-[18px] font-semibold tracking-[-0.01em] truncate min-w-0">{p.name}</h2>
                    {isActive && <Badge tone="accent">Active</Badge>}
                    {p.isDemo ? <Badge>Demo · no PIN</Badge> : hasPin(p) ? <Badge tone="good">PIN set</Badge> : <Badge tone="warn">PIN required</Badge>}
                    {!p.open && (
                      <span className="inline-flex items-center gap-1 font-mono text-[11px] text-muted">
                        <IconLock /> locked
                      </span>
                    )}
                  </div>
                  <p className="font-mono text-[11px] text-muted mt-2 tnum break-all">
                    Created {dateShort(p.createdAt.slice(0, 10))} ·{" "}
                    {p.open ? (
                      <>
                        <CountUp value={p.holdings ?? 0} format="int" /> holding{p.holdings === 1 ? "" : "s"} · <CountUp value={p.snapshots ?? 0} format="int" /> month{p.snapshots === 1 ? "" : "s"} ·{" "}
                      </>
                    ) : null}
                    {fmtBytes(p.size)} · {p.displayPath}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {!isActive && (
                    <form action={switchProfile.bind(null, p.id)}>
                      <Button type="submit" variant="secondary">
                        Switch to this
                      </Button>
                    </form>
                  )}
                  {/* SEC-02: a locked profile can't be deleted from here */}
                  {profiles.length > 1 && p.open && (
                    <DangerForm
                      action={deleteProfileAction.bind(null, p.id)}
                      confirmText={`Delete the profile "${p.name}" and its database file permanently? All its holdings and history will be lost.`}
                      label="Delete"
                      variant="ghost"
                    />
                  )}
                </div>
              </div>

              <div className="mt-4 grid gap-4 md:grid-cols-2">
                {p.open ? (
                  <form action={renameProfileAction} className="flex items-end gap-2">
                    <input type="hidden" name="id" value={p.id} />
                    <Field label="Name" className="flex-1 max-w-xs">
                      <input name="name" defaultValue={p.name} required maxLength={80} pattern=".*\S.*" title="Enter a name (not just spaces)" />
                    </Field>
                    <Button type="submit" variant="secondary">
                      Rename
                    </Button>
                  </form>
                ) : (
                  <p className="text-[12.5px] text-muted self-end">Switch to this profile and unlock it to rename or delete it.</p>
                )}
                {!p.isDemo && (
                  <form action={changePinAction} className="flex items-end gap-2 flex-wrap">
                    <input type="hidden" name="id" value={p.id} />
                    {hasPin(p) && (
                      <Field label="Current PIN" className="w-24">
                        <input name="current" type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="off" required />
                      </Field>
                    )}
                    <Field label={hasPin(p) ? "New PIN" : "PIN"} className="w-24">
                      <input name="pin" type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="off" required />
                    </Field>
                    <Field label="Confirm" className="w-24">
                      <input name="confirm" type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="off" required />
                    </Field>
                    <Button type="submit" variant="secondary">
                      {hasPin(p) ? "Change PIN" : "Set PIN"}
                    </Button>
                  </form>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      </Reveal>

      <Reveal delay={60}>
      <div className="mt-12 grid gap-x-14 gap-y-12 lg:grid-cols-2 items-start">
        <div className="min-w-0">
          <Section label="Create" title="New profile">
            <p className="text-[12.5px] text-ink-2 mb-5">Real profiles need a 4–6 digit PIN. Demo profiles come with sample data and no PIN.</p>
            <div className="max-w-md">
              <NewProfileForm autoFocus={!!isNew} />
            </div>
          </Section>
        </div>
        <div className="min-w-0">
          <Section label="Account" title="Owner password">
            <p className="text-[12.5px] text-ink-2 mb-5">Changing your password signs out every other browser and re-locks their profiles.</p>
            <div className="max-w-md">
              <ChangePasswordForm />
            </div>
          </Section>
        </div>
      </div>
      </Reveal>
    </>
  );
}
