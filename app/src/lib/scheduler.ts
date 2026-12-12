import { captureToday, readAttribution, readDailySeries } from "./daily";
import { dbForProfile, type Db } from "./db";
import { dateShort, inr, inrDelta, pctDelta, todayIst } from "./format";
import { readMarket, refreshMarket } from "./market";
import { refreshAllPrices } from "./prices";
import { refreshLookThrough } from "./fund-portfolios";
import { getProfile, listProfiles, type Profile } from "./profiles";
import { isValidTime, readMeta, readSettings, writeMeta } from "./settings";
import { escapeHtml, sendTelegram } from "./telegram";

const TICK_MS = 5 * 60 * 1000;

const istNowHHMM = () => new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hour12: false });

/**
 * Refresh prices + market, capture today's values, mark the day as done, and send the
 * digest if configured. DAILY-01: "done" is recorded per profile before the digest is
 * sent, so a profile is processed at most once a day whatever its holdings look like.
 */
export async function runDaily(profile: Profile, { digest = true }: { digest?: boolean } = {}): Promise<{ total: number; sent: boolean }> {
  const { db } = dbForProfile(profile);
  await refreshAllPrices(db);
  try {
    await refreshMarket(db);
  } catch {
    /* market tiles are optional */
  }
  try {
    await refreshLookThrough(db); // only fetches portfolios older than a week
  } catch {
    /* look-through is optional */
  }
  const { total } = await captureToday(db);
  writeMeta(db, "lastDailyRun", todayIst());

  let sent = false;
  const s = readSettings(db);
  if (digest && s.telegram?.botToken && s.telegram.chatId) {
    try {
      await sendTelegram(s.telegram.botToken, s.telegram.chatId, buildDigest(db, profile.name));
      writeMeta(db, "telegramLastError", null);
      sent = true;
    } catch (e) {
      // SEC-10: keep the detail server-side; the Settings page reads it from here.
      writeMeta(db, "telegramLastError", e instanceof Error ? e.message : String(e));
      console.error(`[peak] Telegram digest failed for "${profile.name}":`, e instanceof Error ? e.message : e);
    }
  }
  return { total, sent };
}

export function buildDigest(db: Db, profileName: string): string {
  const day = readAttribution(db, "day", "Today", 0);
  const netWorth = readDailySeries(db, 7).at(-1)?.total ?? day.endTotal;
  const pctTxt = day.startTotal > 0 ? ` (${pctDelta((day.total / day.startTotal) * 100)})` : "";
  // DAILY-08: the last two ledger days can be far apart (machine asleep) — name the stretch.
  const gapDays = day.from && day.to ? Math.round((Date.parse(`${day.to}T00:00:00Z`) - Date.parse(`${day.from}T00:00:00Z`)) / 86400000) : 1;
  const when = gapDays <= 1 ? "today" : `since ${dateShort(day.from!)}`;
  const lines: string[] = [];
  lines.push(`<b>PeaK · ${escapeHtml(profileName)}</b>`);
  lines.push(`Net worth <b>${inr(netWorth)}</b> · ${when} ${inrDelta(day.total)}${pctTxt}`);
  if (Math.abs(day.flows) >= 1) lines.push(`<i>${inrDelta(day.flows)} new money not counted as a gain</i>`);
  const up = day.rows.filter((r) => r.change > 0).sort((a, b) => (b.changePct ?? 0) - (a.changePct ?? 0)).slice(0, 2);
  const down = day.rows.filter((r) => r.change < 0).sort((a, b) => (a.changePct ?? 0) - (b.changePct ?? 0)).slice(0, 2);
  if (up.length) lines.push(`▲ ${up.map((r) => `${escapeHtml(r.name)} ${pctDelta(r.changePct ?? 0)}`).join(" · ")}`);
  if (down.length) lines.push(`▼ ${down.map((r) => `${escapeHtml(r.name)} ${pctDelta(r.changePct ?? 0)}`).join(" · ")}`);
  const mk = readMarket(db)
    .filter((m) => m.price !== null)
    .map((m) => `${escapeHtml(m.label)} ${pctDelta(m.dayChangePct ?? 0)}`);
  if (mk.length) lines.push(`<i>${mk.join(" · ")}</i>`);
  return lines.join("\n");
}

let running = false;

async function tick() {
  // DAILY-01: never let a slow pass (Yahoo backoff) overlap the next one.
  if (running) return;
  running = true;
  try {
    const now = istNowHHMM();
    const today = todayIst();
    for (const listed of listProfiles()) {
      try {
        // SEC-09: re-check the registry right before touching the file.
        const p = getProfile(listed.id);
        if (!p) continue;
        const { db } = dbForProfile(p);
        const s = readSettings(db);
        if (now < (isValidTime(s.dailyTime) ? s.dailyTime : "18:30")) continue;
        if (readMeta(db, "lastDailyRun") === today) continue;
        await runDaily(p);
        console.log(`[peak] daily capture done for profile "${p.name}"`);
      } catch (e) {
        console.error(`[peak] daily capture failed for "${listed.name}":`, e instanceof Error ? e.message : e);
      }
    }
  } finally {
    running = false;
  }
}

/** Starts the in-process daily job. Safe to call more than once (HMR). */
export function startScheduler() {
  const g = globalThis as { __peakScheduler?: ReturnType<typeof setInterval> };
  if (g.__peakScheduler) return;
  g.__peakScheduler = setInterval(() => void tick(), TICK_MS);
  setTimeout(() => void tick(), 15000); // first pass shortly after boot
}
