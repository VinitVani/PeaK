import type { Metadata } from "next";
import { IconAlert, IconCheck } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { Button, Field, FormSection, PageHeader } from "@/components/ui";
import { rebuildHistory, saveSettings, sendTestDigest } from "@/lib/actions";
import { dailyRowCount } from "@/lib/daily";
import { pageConn } from "@/lib/db";
import { SOURCE_LABELS, engineHealth } from "@/lib/engine";
import { DEFAULT_OLLAMA_URL, SUGGESTED_MODEL, ollamaStatus } from "@/lib/ollama";
import { readMeta, readSettings } from "@/lib/settings";
import { ASSET_CLASSES, ASSET_CLASS_LABELS } from "@/lib/types";

export const metadata: Metadata = { title: "Settings" };

const ERRORS: Record<string, string> = {
  targets: "Each target must be a number between 0 and 100.",
  "targets-sum": "Your targets add up to more than 100%. Lower some of them and save again.",
  expenses: "Monthly expenses must be a positive number.",
  time: "Pick a valid daily time between 00:00 and 23:59.",
  ai: "The Ollama address must be an http(s) URL, for example http://localhost:11434.",
  goal: "Check the goal fields: amounts must be positive numbers and the target month a real month.",
};

export default async function SettingsPage({ searchParams }: PageProps<"/settings">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { db, profile } = conn;
  const { saved, tg, history, err } = await searchParams;
  const s = readSettings(db);
  const dailyRows = dailyRowCount(db);
  const targetTotal = Object.values(s.targets).reduce((a, b) => a + (b ?? 0), 0);
  const error = typeof err === "string" ? ERRORS[err] : undefined;
  const [aiStatus, engine] = await Promise.all([ollamaStatus(s.ai?.baseUrl ?? DEFAULT_OLLAMA_URL, 4000), engineHealth()]);

  // SEC-10: the URL carries only a fixed code; details come from the server.
  const tgMsg =
    tg === "ok"
      ? { ok: true, text: "Test message sent — check Telegram." }
      : tg === "missing"
        ? { ok: false, text: "Save a bot token and chat id first." }
        : tg === "error"
          ? { ok: false, text: `Telegram rejected the test message${readMeta(db, "telegramLastError") ? `: ${readMeta(db, "telegramLastError")}` : ""}. Check the token and chat id.` }
          : null;

  return (
    <>
      <PageHeader eyebrow="Preferences" title="Settings" subtitle="Targets power the allocation insights; Telegram and the daily time drive your evening digest." />
      {saved && (
        <p className="mb-5 inline-flex items-center gap-2 text-[13px] font-medium text-good bg-good-bg px-3 py-2 rounded-lg">
          <IconCheck /> Settings saved.
        </p>
      )}
      {error && (
        <p role="alert" className="mb-5 flex items-center gap-2 text-[13px] font-medium text-bad bg-bad-bg px-3 py-2 rounded-lg">
          <IconAlert /> {error}
        </p>
      )}
      {tgMsg && (
        <p role="status" className={`mb-5 flex items-center gap-2 text-[13px] font-medium px-3 py-2 rounded-lg ${tgMsg.ok ? "text-good bg-good-bg" : "text-bad bg-bad-bg"}`}>
          {tgMsg.ok ? <IconCheck /> : <IconAlert />} {tgMsg.text}
        </p>
      )}
      {history && (
        <p className="mb-5 inline-flex items-center gap-2 text-[13px] font-medium text-good bg-good-bg px-3 py-2 rounded-lg">
          <IconCheck /> Daily history rebuilt.
        </p>
      )}

      <div className="max-w-4xl">
        <Reveal>
        <form action={saveSettings}>
          <input type="hidden" name="profileId" value={profile.id} />

          <FormSection title="Target allocation" description={`Percent of net worth per asset class. Leave blank for no target; the total can't exceed 100%.${targetTotal ? ` Currently totals ${targetTotal}%.` : ""}`}>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-4">
              {ASSET_CLASSES.map((c) => (
                <Field key={c} label={ASSET_CLASS_LABELS[c]}>
                  <div className="relative">
                    {/* UI-04: step="any" so values like 12.5 aren't rejected by the browser */}
                    <input name={`target_${c}`} type="number" min={0} max={100} step="any" defaultValue={s.targets[c] ?? ""} className="w-full pr-8" />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-muted">%</span>
                  </div>
                </Field>
              ))}
            </div>
          </FormSection>

          <FormSection title="Monthly expenses" description="Used to show how many months of spending your cash would cover.">
            <Field label="Average monthly expenses (₹)" className="max-w-xs">
              <input name="monthlyExpenses" type="number" min={0} step="any" defaultValue={s.monthlyExpenses ?? ""} placeholder="e.g. 62500" />
            </Field>
          </FormSection>

          <FormSection title="Goal" description="A target corpus to work towards. The Plan page draws your goal line from it and projects when you'll get there.">
            <div className="grid sm:grid-cols-3 gap-4">
              <Field label="Target corpus (₹)" hint="Powers the Plan page's goal line. Blank = no goal.">
                <input name="goalAmount" type="number" min={0} step="any" defaultValue={s.goal?.amount ?? ""} placeholder="e.g. 30000000" />
              </Field>
              <Field label="Target month (optional)">
                <input name="goalDate" type="month" defaultValue={s.goal?.date ?? ""} />
              </Field>
              <Field label="Monthly investing (optional)" hint="Blank = your recent average contribution">
                <input name="goalMonthly" type="number" min={0} step="any" defaultValue={s.goal?.monthly ?? ""} placeholder="e.g. 50000" />
              </Field>
            </div>
          </FormSection>

          <FormSection title="Daily digest" description="Every day at the time below (while the app is running) PeaK fetches prices, records the day's values and — if Telegram is set up — messages you a short summary.">
            <Field label="Run daily at (IST)" className="max-w-[160px]">
              <input name="dailyTime" type="time" required defaultValue={s.dailyTime} />
            </Field>
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Telegram bot token" hint={s.telegram ? "A token is saved. Leave blank to keep it, or paste a new one." : "Create a bot with @BotFather; paste the token."}>
                {/* SEC-13: the saved token is never rendered into the page */}
                <input name="telegramToken" type="password" defaultValue="" placeholder={s.telegram ? "•••••••• (saved)" : "123456:ABC-DEF…"} autoComplete="off" />
              </Field>
              <Field label="Chat id" hint="Message your bot once, then read the id from @userinfobot or the getUpdates API.">
                <input name="telegramChat" defaultValue={s.telegram?.chatId ?? ""} placeholder="e.g. 987654321" autoComplete="off" />
              </Field>
            </div>
            {s.telegram && (
              <label className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" name="telegramRemove" className="accent-[var(--accent)]" /> Disconnect Telegram (removes the saved token)
              </label>
            )}
            <p className="text-[12px] text-muted">The token is stored only in this profile&apos;s local database and used solely to call api.telegram.org.</p>
          </FormSection>

          <FormSection title="Monthly review (local AI)" description="A model running on this Mac through Ollama writes a short monthly review from PeaK's own numbers. Nothing is sent to the internet.">
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Ollama address" hint={aiStatus.ok ? `Running · ${aiStatus.models.length} model${aiStatus.models.length === 1 ? "" : "s"} available` : `${aiStatus.reason}. Install it from ollama.com, then run: ollama pull ${SUGGESTED_MODEL}`}>
                <input name="aiBaseUrl" defaultValue={s.ai?.baseUrl ?? DEFAULT_OLLAMA_URL} placeholder={DEFAULT_OLLAMA_URL} autoComplete="off" />
              </Field>
              <Field label="Model" hint={`Leave blank to turn the review off. Suggested: ${SUGGESTED_MODEL}`}>
                <input name="aiModel" list="ollama-models" defaultValue={s.ai?.model ?? ""} placeholder={SUGGESTED_MODEL} autoComplete="off" />
                {aiStatus.ok && (
                  <datalist id="ollama-models">
                    {aiStatus.models.map((m) => (
                      <option key={m} value={m} />
                    ))}
                  </datalist>
                )}
              </Field>
            </div>
            <p className="text-[12px] text-muted">The model only receives the same numbers Portfolio shows — you can inspect them under every review — and every figure it writes back is checked against them.</p>
          </FormSection>

          <div className="py-6 border-b border-line flex flex-wrap gap-2">
            <Button type="submit">Save settings</Button>
          </div>
        </form>
        </Reveal>

        <Reveal delay={40}>
        <FormSection title="Analytics engine" description="The local Python engine that reads your Groww reports and works out every holding, month and return from them. It runs on this Mac and only answers requests from it.">
          {engine.ok ? (
            <p role="status" className="flex items-start gap-2 text-[13px] text-good">
              <IconCheck />
              <span>
                Running · {SOURCE_LABELS[engine.data.source] ?? engine.data.source} · {engine.data.holdings} holding
                {engine.data.holdings === 1 ? "" : "s"} · engine v{engine.data.version}
              </span>
            </p>
          ) : (
            <p role="status" className="flex items-start gap-2 text-[13px] text-ink-2">
              <IconAlert />
              <span>{engine.reason}</span>
            </p>
          )}
          {engine.ok && engine.data.source === "demo" && (
            <p className="text-[12px] text-muted">The engine is using a synthetic portfolio. Put your Groww mutual fund order history (.xlsx) in engine/data/groww/ to use your own.</p>
          )}
        </FormSection>
        </Reveal>

        <Reveal delay={60}>
        <FormSection title="Maintenance" description="Tools for the daily ledger and the digest.">
          <div className="flex flex-wrap items-center gap-2">
            <form action={sendTestDigest}>
              <input type="hidden" name="profileId" value={profile.id} />
              <Button type="submit" variant="secondary" disabled={!s.telegram}>
                Send test digest
              </Button>
            </form>
            <form action={rebuildHistory}>
              <input type="hidden" name="profileId" value={profile.id} />
              <Button type="submit" variant="secondary">
                Rebuild 90-day history
              </Button>
            </form>
          </div>
          <p className="text-[12px] text-muted">
            <span className="tnum">{dailyRows}</span> daily rows stored. Rebuilding refills days reconstructed from price history; days PeaK already recorded are kept as they were.
          </p>
        </FormSection>
        </Reveal>
      </div>
    </>
  );
}
