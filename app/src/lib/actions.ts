"use server";

import { and, count, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  PIN_RE,
  changePassword,
  clearFailures,
  createAccount,
  endSession,
  hasPin,
  hashSecret,
  isUnlocked,
  lock,
  lockoutSeconds,
  loginBucket,
  readSession,
  recordFailure,
  rememberDevice,
  requestPasswordReset,
  requiresPin,
  resetPassword,
  startSession,
  unlock,
  verifyAccount,
  verifySecret,
} from "./auth";
import { backfillHistory, captureToday, checkIn, clearHoldingHistory, clearMonthHistory } from "./daily";
import { actionConn, closeDb, dbForProfile, holdings, snapshots, snapshotEntries } from "./db";
import { seedDemo } from "./db/seed-demo.mjs";
import { engineGrowwMonthly } from "./engine";
import { applySync } from "./groww-sync";
import { DEFAULT_OLLAMA_URL } from "./ollama";
import { generateReview } from "./review";
import { clearManualLink, parseGrowwUrl, refreshLookThrough, setManualLink } from "./fund-portfolios";
import { currentMonth, isValidMonth } from "./format";
import { INDIAN_TICKER_RE, clearPriceCache, refreshAllPrices } from "./prices";
import {
  PROFILE_COOKIE,
  createProfile,
  deleteProfile,
  getActiveProfile,
  getProfile,
  listProfiles,
  profilePath,
  renameProfile,
  updateProfile,
} from "./profiles";
import { buildDigest } from "./scheduler";
import { isValidTime, readSettings, writeMeta, writeSettings } from "./settings";
import { sendTelegram } from "./telegram";
import { ASSET_CLASSES, CASH_LIKE_TYPES, HOLDING_TYPES, PRICE_SOURCES, type AssetClass, type HoldingType, type PriceSource, type Settings } from "./types";

// ---------- Helpers ----------

function str(fd: FormData, key: string): string {
  const v = fd.get(key);
  return typeof v === "string" ? v.trim() : "";
}

type Parsed = { kind: "blank" } | { kind: "invalid" } | { kind: "ok"; value: number };

/**
 * Parses a non-negative amount, tolerating ₹, commas and spaces. DATA-02 / SEC-11: "blank"
 * and "invalid" are different outcomes, so a typo is never mistaken for "skip".
 */
function parseAmount(fd: FormData, key: string): Parsed {
  const raw = str(fd, key).replace(/[,₹\s]/g, "");
  if (raw === "") return { kind: "blank" };
  if (!/^\d+(\.\d+)?$/.test(raw)) return { kind: "invalid" };
  const value = Number(raw);
  return Number.isFinite(value) ? { kind: "ok", value } : { kind: "invalid" };
}

const okOrNull = (p: Parsed) => (p.kind === "ok" ? p.value : null);

/** Collapses whitespace; an all-space name becomes "" (UI-01). */
const cleanName = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 80);

function isHoldingType(s: string): s is HoldingType {
  return (HOLDING_TYPES as readonly string[]).includes(s);
}
function isAssetClass(s: string): s is AssetClass {
  return (ASSET_CLASSES as readonly string[]).includes(s);
}

function revalidateAll() {
  revalidatePath("/", "layout");
}

const profileChanged = (name: string) =>
  `The active profile changed to "${name}" in another tab, so nothing was saved. Switch back to the profile you were editing and try again.`;

export type FormState = { error: string | null };

// ---------- Holdings ----------

export async function saveHolding(_prev: FormState, fd: FormData): Promise<FormState> {
  const { db, profile } = await actionConn();
  if (str(fd, "profileId") !== profile.id) return { error: profileChanged(profile.name) }; // SEC-04

  const name = cleanName(str(fd, "name"));
  if (!name) return { error: "Give the holding a name." };
  const type = str(fd, "type");
  if (!isHoldingType(type)) return { error: "Pick a valid type." };
  const assetClass = str(fd, "assetClass");
  if (!isAssetClass(assetClass)) return { error: "Pick a valid asset class." };
  const institution = cleanName(str(fd, "institution")) || null;
  const notes = str(fd, "notes").slice(0, 300) || null;

  const priceSourceRaw = str(fd, "priceSource");
  const priceSource: PriceSource | null = (PRICE_SOURCES as readonly string[]).includes(priceSourceRaw) ? (priceSourceRaw as PriceSource) : null;
  const symbol = priceSource === "gold_spot" ? null : str(fd, "symbol").toUpperCase() || null;
  // CALC-07: only rupee-denominated listings can be priced correctly.
  if (priceSource === "yahoo" && symbol && !INDIAN_TICKER_RE.test(symbol)) {
    return { error: `Only NSE (.NS) and BSE (.BO) tickers are supported, because every value in PeaK is in rupees. "${symbol}" isn't one.` };
  }
  if (priceSource === "mfapi" && symbol && !/^\d+$/.test(symbol)) return { error: "Pick the fund from the search results." };
  const linked = priceSource !== null && (priceSource === "gold_spot" || symbol !== null);

  // SEC-11: SIP amount must be a positive number, with a real day of the month.
  const sip = parseAmount(fd, "sipAmount");
  if (sip.kind === "invalid") return { error: "SIP amount must be a positive number." };
  const sipAmount = okOrNull(sip) || null;
  let sipDay: number | null = null;
  if (sipAmount !== null) {
    const d = okOrNull(parseAmount(fd, "sipDay"));
    if (d === null || !Number.isInteger(d) || d < 1 || d > 28) return { error: "Pick the day your SIP is debited (1–28)." };
    sipDay = d;
  }

  const values = {
    name,
    type,
    assetClass,
    institution,
    notes,
    symbol: linked ? symbol : null,
    priceSource: linked ? priceSource : null,
    sipAmount,
    sipDay,
  };

  const idRaw = str(fd, "id");
  let relinked = false;
  if (idRaw) {
    const id = Number(idRaw);
    const before = Number.isInteger(id) ? db.select().from(holdings).where(eq(holdings.id, id)).get() : undefined;
    if (!before) return { error: "That holding no longer exists." };
    db.update(holdings).set(values).where(eq(holdings.id, id)).run();
    // DAILY-10: a new ticker or scheme code means every stored price belongs to the old
    // instrument. Drop the cache *and* this holding's daily history, or the switch reads as
    // a one-day market move and leaves a permanent step in the performance index.
    if (before.symbol !== values.symbol || before.priceSource !== values.priceSource) {
      await clearPriceCache(id, db);
      relinked = clearHoldingHistory(db, id) > 0;
    }
  } else {
    db.insert(holdings).values({ ...values, createdAt: new Date().toISOString() }).run();
  }
  revalidateAll();
  redirect(relinked ? "/portfolio?relinked=1" : "/portfolio");
}

export async function setHoldingActive(profileId: string, id: number, isActive: boolean) {
  const { db } = await actionConn(profileId);
  db.update(holdings).set({ isActive }).where(eq(holdings.id, id)).run();
  // DATA-07: an archived holding stops refreshing, so a cached quote would sit there frozen
  // and keep reporting the day it was archived as today's move.
  if (!isActive) await clearPriceCache(id, db);
  revalidateAll();
}

export async function deleteHolding(profileId: string, id: number) {
  const { db } = await actionConn(profileId);
  db.delete(holdings).where(eq(holdings.id, id)).run();
  revalidateAll();
  redirect("/portfolio");
}

// ---------- Snapshots ----------

export async function createSnapshot(fd: FormData) {
  await actionConn();
  const month = str(fd, "month");
  // UI-03: browsers without a month picker send free text — explain instead of crashing.
  if (!isValidMonth(month)) redirect("/history?err=month");
  if (month > currentMonth()) redirect("/history?err=future"); // DATA-05
  redirect(`/snapshots/${month}`);
}

export type SnapshotState = { error: string | null; invalid: number[] };

/**
 * Upserts one month's entries. The form posts, for each holding id `h` it shows:
 *   invested_h, value_h, units_h, price_h  (blank value = holding skipped this month)
 */
export async function saveSnapshot(_prev: SnapshotState, fd: FormData): Promise<SnapshotState> {
  const { db, profile } = await actionConn();
  if (str(fd, "profileId") !== profile.id) return { error: profileChanged(profile.name), invalid: [] }; // SEC-04
  const month = str(fd, "month");
  if (!isValidMonth(month)) return { error: "That isn't a valid month.", invalid: [] };
  if (month > currentMonth()) return { error: "You can't record a month that hasn't started yet.", invalid: [] }; // DATA-05
  const note = str(fd, "note").slice(0, 300) || null;

  // DATA-01: only touch holdings this form actually rendered (archived ones are left alone).
  const inForm = db
    .select()
    .from(holdings)
    .all()
    .filter((h) => fd.has(`value_${h.id}`));

  // DATA-10: remember whether the form actually rendered units/price for a row. A holding
  // that isn't unit-priced (or was unlinked) posts neither, and must keep what's stored.
  const parsed: { id: number; type: HoldingType; value: Parsed; invested: Parsed; units: Parsed; price: Parsed; hasUnits: boolean; hasPrice: boolean }[] = [];
  const invalid: { id: number; name: string }[] = [];
  for (const h of inForm) {
    const row = {
      id: h.id,
      type: h.type as HoldingType,
      value: parseAmount(fd, `value_${h.id}`),
      invested: parseAmount(fd, `invested_${h.id}`),
      units: parseAmount(fd, `units_${h.id}`),
      price: parseAmount(fd, `price_${h.id}`),
      hasUnits: fd.has(`units_${h.id}`),
      hasPrice: fd.has(`price_${h.id}`),
    };
    if ([row.value, row.invested, row.units, row.price].some((p) => p.kind === "invalid")) invalid.push({ id: h.id, name: h.name });
    else parsed.push(row);
  }
  // DATA-02: a typo stops the save — nothing is deleted.
  if (invalid.length > 0) {
    return {
      error: `${invalid.length === 1 ? "One entry isn't" : `${invalid.length} entries aren't`} a valid non-negative number (${invalid
        .map((i) => i.name)
        .join(", ")}). Nothing was saved — fix the highlighted fields and save again.`,
      invalid: invalid.map((i) => i.id),
    };
  }

  db.transaction((tx) => {
    let snap = tx.select().from(snapshots).where(eq(snapshots.month, month)).get();
    if (!snap) {
      snap = tx.insert(snapshots).values({ month, note, createdAt: new Date().toISOString() }).returning().get();
    } else {
      tx.update(snapshots).set({ note }).where(eq(snapshots.id, snap.id)).run();
    }

    for (const r of parsed) {
      // DATA-03: a blank value means "skip this month", even when units and price are filled in.
      if (r.value.kind !== "ok") {
        tx.delete(snapshotEntries)
          .where(and(eq(snapshotEntries.snapshotId, snap.id), eq(snapshotEntries.holdingId, r.id)))
          .run();
        continue;
      }
      const value = r.value.value;
      const invested = CASH_LIKE_TYPES.has(r.type) ? value : (okOrNull(r.invested) ?? value);
      // DATA-10: only overwrite units/price when the form rendered them — otherwise saving
      // any month after unlinking a holding would silently erase its recorded unit count.
      const existing = tx.select().from(snapshotEntries).where(and(eq(snapshotEntries.snapshotId, snap.id), eq(snapshotEntries.holdingId, r.id))).get();
      const units = r.hasUnits ? okOrNull(r.units) : (existing?.units ?? null);
      const price = r.hasPrice ? okOrNull(r.price) : (existing?.price ?? null);
      tx.insert(snapshotEntries)
        .values({ snapshotId: snap.id, holdingId: r.id, invested, value, units, price })
        .onConflictDoUpdate({ target: [snapshotEntries.snapshotId, snapshotEntries.holdingId], set: { invested, value, units, price } })
        .run();
    }

    // DATA-04: never keep a month with no entries.
    const left = tx.select({ n: count() }).from(snapshotEntries).where(eq(snapshotEntries.snapshotId, snap.id)).get()?.n ?? 0;
    if (left === 0) tx.delete(snapshots).where(eq(snapshots.id, snap.id)).run();
  });

  // DATA-11: fold the update into today's ledger immediately. Otherwise Today's headline
  // reads the new snapshot while the chart under it still shows the old capture, and the
  // period tiles ignore the update entirely until the next refresh.
  await captureToday(db);
  revalidateAll();
  redirect("/");
}

export async function deleteSnapshot(profileId: string, id: number) {
  const { db } = await actionConn(profileId);
  const snap = db.select().from(snapshots).where(eq(snapshots.id, id)).get();
  if (snap) {
    db.delete(snapshots).where(eq(snapshots.id, id)).run();
    // DATA-09: daily_values has no foreign key to snapshots, so take that month's rows with
    // it — otherwise Today and the 90-day chart keep reporting a month that no longer exists.
    clearMonthHistory(db, snap.month);
  }
  revalidateAll();
  redirect("/history");
}

// ---------- Settings ----------

export async function saveSettings(fd: FormData) {
  const { db } = await actionConn(str(fd, "profileId"));

  // SEC-11: targets 0–100 each and at most 100 in total.
  const targets: Settings["targets"] = {};
  let sum = 0;
  for (const c of ASSET_CLASSES) {
    const p = parseAmount(fd, `target_${c}`);
    if (p.kind === "invalid" || (p.kind === "ok" && p.value > 100)) redirect("/settings?err=targets");
    if (p.kind === "ok" && p.value > 0) {
      targets[c] = p.value;
      sum += p.value;
    }
  }
  if (sum > 100.0001) redirect("/settings?err=targets-sum");

  const expenses = parseAmount(fd, "monthlyExpenses");
  if (expenses.kind === "invalid") redirect("/settings?err=expenses");

  const dailyTime = str(fd, "dailyTime");
  if (!isValidTime(dailyTime)) redirect("/settings?err=time");

  // SEC-13: the saved token is never sent back to the page; a blank field keeps it.
  const current = readSettings(db);
  const botToken = str(fd, "telegramToken") || current.telegram?.botToken || "";
  const chatId = str(fd, "telegramChat");
  const telegram = fd.get("telegramRemove") === "on" ? null : botToken && chatId ? { botToken, chatId } : null;

  // Local model for the monthly review. A blank model turns it off; the address must be a
  // real http(s) URL because the portfolio facts are posted to it.
  const aiModel = str(fd, "aiModel").trim();
  const aiBaseUrl = (str(fd, "aiBaseUrl").trim() || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  if (aiModel && !/^https?:\/\/[^\s/]+/.test(aiBaseUrl)) redirect("/settings?err=ai");
  const ai = aiModel ? { baseUrl: aiBaseUrl, model: aiModel } : null;

  // The goal line: a positive target amount turns it on; date must be a real month.
  const goalAmount = parseAmount(fd, "goalAmount");
  if (goalAmount.kind === "invalid") redirect("/settings?err=goal");
  const goalDateRaw = str(fd, "goalDate").trim();
  if (goalDateRaw && !/^\d{4}-(0[1-9]|1[0-2])$/.test(goalDateRaw)) redirect("/settings?err=goal");
  const goalMonthly = parseAmount(fd, "goalMonthly");
  if (goalMonthly.kind === "invalid") redirect("/settings?err=goal");
  const amount = okOrNull(goalAmount);
  const goal = amount && amount > 0 ? { amount, date: goalDateRaw || null, monthly: okOrNull(goalMonthly) } : null;

  writeSettings(db, { targets, monthlyExpenses: okOrNull(expenses), telegram, dailyTime, ai, goal });
  revalidateAll();
  redirect("/settings?saved=1");
}

export async function sendTestDigest(fd: FormData) {
  const { db, profile } = await actionConn(str(fd, "profileId"));
  const s = readSettings(db);
  if (!s.telegram) redirect("/settings?tg=missing");
  try {
    await sendTelegram(s.telegram.botToken, s.telegram.chatId, buildDigest(db, profile.name));
    writeMeta(db, "telegramLastError", null);
  } catch (e) {
    // SEC-10: keep the detail server-side; the URL only carries a fixed code.
    writeMeta(db, "telegramLastError", e instanceof Error ? e.message : String(e));
    redirect("/settings?tg=error");
  }
  redirect("/settings?tg=ok");
}

// ---------- Daily ----------

/**
 * Writes the engine's Groww figures into this profile's holdings and monthly history.
 * The plan is recomputed here from a fresh engine call; the form only carries the
 * user's "same fund" links, which applySync validates.
 */
export async function syncGrowwAction(fd: FormData) {
  const { db, profile } = await actionConn(str(fd, "profileId"));
  if (profile.isDemo) redirect("/portfolio?sync_error=demo");
  const res = await engineGrowwMonthly();
  if (!res.ok) redirect("/portfolio?sync_error=engine");

  const links = new Map<string, number>();
  for (const [key, raw] of fd.entries()) {
    if (!key.startsWith("link_") || typeof raw !== "string" || raw === "new") continue;
    const id = Number(raw);
    if (Number.isInteger(id) && id > 0) links.set(key.slice(5), id);
  }

  let result;
  try {
    result = applySync(db, res.data, currentMonth(), links);
  } catch {
    redirect("/portfolio?sync=preview&sync_error=stale");
  }
  // DAILY-10: a linked holding changed scheme code, so its stored prices belong to nothing.
  for (const id of result.linked) clearHoldingHistory(db, id);
  // New and relinked funds have no cached price yet; fetch today's NAVs so every page
  // values them live, exactly as the Funds page does. A failed fetch keeps snapshot values.
  try {
    await refreshAllPrices(db);
  } catch {
    // Prices refresh again on the next scheduled run or the Refresh prices button.
  }
  await captureToday(db);
  revalidateAll();
  redirect(`/portfolio?synced=${result.monthsWritten}`);
}

export async function rebuildHistory(fd: FormData) {
  const { db } = await actionConn(str(fd, "profileId"));
  await backfillHistory(db);
  revalidateAll();
  redirect("/settings?history=1");
}

export async function checkInAction(profileId: string) {
  const { db, profile } = await actionConn();
  if (profile.id !== profileId) return; // switched in another tab — don't record for the wrong profile
  checkIn(db);
  revalidateAll();
}

// ---------- Monthly review ----------

export type ReviewState = { error: string | null };

/** Asks the local model for this month's review. Slow (a local model), so it reports errors inline. */
export async function generateReviewAction(_prev: ReviewState, fd: FormData): Promise<ReviewState> {
  const { db, profile } = await actionConn();
  if (str(fd, "profileId") !== profile.id) return { error: profileChanged(profile.name) }; // SEC-04
  const s = readSettings(db);
  if (!s.ai) return { error: "Pick a local model under Settings → Monthly review first." };
  try {
    await generateReview(db, profile.name, s.ai);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "The review couldn't be generated." };
  }
  revalidateAll();
  redirect("/review?generated=1");
}

// ---------- Look-through ----------

export type LookThroughState = { error: string | null };

export async function refreshLookThroughAction(_prev: LookThroughState, fd: FormData): Promise<LookThroughState> {
  const { db, profile } = await actionConn();
  if (str(fd, "profileId") !== profile.id) return { error: profileChanged(profile.name) }; // SEC-04
  try {
    const { funds, failed } = await refreshLookThrough(db, { force: true });
    if (funds > 0 && failed === funds) return { error: "Couldn't fetch any fund portfolio — Groww may be unreachable. The last good copy is still shown." };
  } catch (e) {
    return { error: e instanceof Error ? e.message : "The refresh failed." };
  }
  revalidateAll();
  redirect("/exposure?refreshed=1");
}

/** Links an unmatched fund or share to a Groww page the owner picked by hand. */
export async function linkLookThroughAction(_prev: LookThroughState, fd: FormData): Promise<LookThroughState> {
  const { db, profile } = await actionConn();
  if (str(fd, "profileId") !== profile.id) return { error: profileChanged(profile.name) }; // SEC-04
  const key = str(fd, "key");
  if (!/^(mf|ticker):/.test(key)) return { error: "Unknown holding." };
  if (fd.get("unlink")) {
    clearManualLink(db, key);
  } else {
    const parsed = parseGrowwUrl(str(fd, "url"));
    const want = key.startsWith("mf:") ? "scheme" : "stock";
    if (!parsed) return { error: "Paste a groww.in/mutual-funds/… or groww.in/stocks/… link." };
    if (parsed.kind !== want) return { error: want === "scheme" ? "This holding is a mutual fund — paste a groww.in/mutual-funds/… link." : "This holding is a share — paste a groww.in/stocks/… link." };
    setManualLink(db, key, parsed.id, parsed.kind);
  }
  try {
    await refreshLookThrough(db);
  } catch {
    /* the page shows what's missing */
  }
  revalidateAll();
  redirect("/exposure");
}

// ---------- Account & sessions ----------

export type AuthState = { error: string | null; username?: string };

async function assertSession() {
  if (!(await readSession())) redirect("/login");
}

export async function signUp(_prev: AuthState, fd: FormData): Promise<AuthState> {
  const username = str(fd, "username");
  const password = String(fd.get("password") ?? "");
  const confirm = String(fd.get("confirm") ?? "");
  if (password !== confirm) return { error: "Passwords don't match.", username };
  try {
    createAccount(username, password);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Could not create the account.", username };
  }
  await startSession();
  await rememberDevice();
  redirect("/");
}

export async function signIn(_prev: AuthState, fd: FormData): Promise<AuthState> {
  const username = str(fd, "username");
  const password = String(fd.get("password") ?? "");
  const bucket = await loginBucket(); // SEC-06
  const wait = lockoutSeconds(bucket);
  if (wait > 0) return { error: `Too many attempts from this browser. Try again in ${wait}s.`, username };
  if (!verifyAccount(username, password)) {
    recordFailure(bucket);
    return { error: "Wrong username or password.", username };
  }
  clearFailures(bucket);
  await startSession(); // AUTH-01: canonical username, whatever case was typed
  await rememberDevice();
  redirect("/");
}

export type ResetState = { error: string | null; sent?: boolean };

/** Writes a one-time reset code to data/password-reset.txt (proof of access to this machine). */
export async function requestResetAction(): Promise<ResetState> {
  const bucket = await loginBucket("reset");
  const wait = lockoutSeconds(bucket);
  if (wait > 0) return { error: `Too many attempts from this browser. Try again in ${wait}s.` };
  try {
    requestPasswordReset();
  } catch {
    redirect("/signup");
  }
  return { error: null, sent: true };
}

export async function resetPasswordAction(_prev: ResetState, fd: FormData): Promise<ResetState> {
  const bucket = await loginBucket("reset");
  const wait = lockoutSeconds(bucket);
  if (wait > 0) return { error: `Too many attempts from this browser. Try again in ${wait}s.`, sent: true };
  const next = String(fd.get("next") ?? "");
  if (next !== String(fd.get("confirm") ?? "")) return { error: "New passwords don't match.", sent: true };
  try {
    resetPassword(String(fd.get("code") ?? ""), next);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not reset the password.";
    if (!msg.startsWith("New password")) recordFailure(bucket);
    return { error: msg, sent: true };
  }
  clearFailures(bucket);
  clearFailures(await loginBucket());
  await startSession();
  await rememberDevice();
  redirect("/");
}

export async function signOutAction() {
  await endSession();
  redirect("/login");
}

export type PasswordState = { error: string | null; ok?: boolean };

/** SEC-14: change the password; signs out every other browser. */
export async function changePasswordAction(_prev: PasswordState, fd: FormData): Promise<PasswordState> {
  await assertSession();
  const bucket = await loginBucket("password");
  const wait = lockoutSeconds(bucket);
  if (wait > 0) return { error: `Too many attempts. Try again in ${wait}s.` };
  const next = String(fd.get("next") ?? "");
  if (next !== String(fd.get("confirm") ?? "")) return { error: "New passwords don't match." };
  try {
    changePassword(String(fd.get("current") ?? ""), next);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Could not change the password.";
    if (msg.startsWith("Current password")) recordFailure(bucket);
    return { error: msg };
  }
  clearFailures(bucket);
  await startSession(); // keep this browser signed in
  const active = await getActiveProfile();
  if (requiresPin(active) && hasPin(active)) await unlock(active); // and its current profile open
  revalidateAll();
  return { error: null, ok: true };
}

// ---------- Profile PINs ----------

export async function setPinAction(_prev: AuthState, fd: FormData): Promise<AuthState> {
  await assertSession();
  const p = await getActiveProfile();
  if (p.isDemo) return { error: "Demo profiles don't use a PIN." };
  if (hasPin(p)) return { error: "This profile already has a PIN." };
  const pin = str(fd, "pin");
  if (!PIN_RE.test(pin)) return { error: "PIN must be 4–6 digits." };
  if (pin !== str(fd, "confirm")) return { error: "PINs don't match." };
  const { hash, salt } = hashSecret(pin);
  updateProfile(p.id, { pinHash: hash, pinSalt: salt });
  await unlock({ ...p, pinHash: hash, pinSalt: salt });
  revalidateAll();
  return { error: null };
}

export async function unlockAction(_prev: AuthState, fd: FormData): Promise<AuthState> {
  await assertSession();
  const p = await getActiveProfile();
  if (!hasPin(p)) return { error: "No PIN set for this profile." };
  const key = `pin:${p.id}`;
  const wait = lockoutSeconds(key);
  if (wait > 0) return { error: `Too many attempts. Try again in ${wait}s.` };
  if (!verifySecret(str(fd, "pin"), p.pinHash!, p.pinSalt!)) {
    recordFailure(key);
    return { error: "Incorrect PIN." };
  }
  clearFailures(key);
  await unlock(p);
  revalidateAll();
  return { error: null };
}

export async function lockAction() {
  await assertSession();
  await lock(await getActiveProfile());
  revalidateAll();
  redirect("/");
}

/** Change (or set) a PIN from the Profiles page. Changing requires the current PIN. */
export async function changePinAction(fd: FormData) {
  await assertSession();
  const p = getProfile(str(fd, "id"));
  if (!p) redirect("/profiles");
  if (p.isDemo) redirect("/profiles?pin=demo");
  const next = str(fd, "pin");
  if (!PIN_RE.test(next) || next !== str(fd, "confirm")) redirect("/profiles?pin=invalid");
  if (hasPin(p)) {
    const key = `pin:${p.id}`;
    // UI-09: report a lockout as a lockout, and don't extend it while it's active.
    const wait = lockoutSeconds(key);
    if (wait > 0) redirect(`/profiles?pin=wait&s=${wait}`);
    if (!verifySecret(str(fd, "current"), p.pinHash!, p.pinSalt!)) {
      recordFailure(key);
      redirect("/profiles?pin=wrong");
    }
    clearFailures(key);
  }
  const { hash, salt } = hashSecret(next);
  updateProfile(p.id, { pinHash: hash, pinSalt: salt });
  const active = await getActiveProfile();
  if (active.id === p.id) await unlock({ ...p, pinHash: hash, pinSalt: salt });
  revalidateAll();
  redirect("/profiles?pin=ok");
}

// ---------- Profiles ----------

async function setActiveCookie(id: string) {
  (await cookies()).set(PROFILE_COOKIE, id, { path: "/", maxAge: 60 * 60 * 24 * 365, sameSite: "lax", httpOnly: true });
}

export async function switchProfile(id: string) {
  await assertSession();
  const target = getProfile(id);
  if (!target) redirect("/profiles?err=unknown");
  // SEC-14: switching to a PIN-protected profile always re-asks for the PIN, even inside
  // the unlock window — so the demo profile can be shown around without the real one
  // sitting one click away behind a still-warm unlock cookie.
  if (requiresPin(target)) await lock(target);
  await setActiveCookie(id);
  revalidateAll();
  redirect("/");
}

export type NewProfileState = { error: string | null; name?: string; demo?: boolean };

export async function createProfileAction(_prev: NewProfileState, fd: FormData): Promise<NewProfileState> {
  await assertSession();
  const name = cleanName(str(fd, "name"));
  const isDemo = fd.get("demo") === "on";
  const echo = { name: str(fd, "name"), demo: isDemo }; // UI-10: keep what was typed on error
  if (!name) return { error: "Give the profile a name.", ...echo };
  const pin = str(fd, "pin");
  if (!isDemo) {
    if (!PIN_RE.test(pin)) return { error: "Real profiles need a 4–6 digit PIN (or tick “Demo profile”).", ...echo };
    if (pin !== str(fd, "confirm")) return { error: "PINs don't match.", ...echo };
  }
  const p = createProfile(name, { isDemo, pin: isDemo ? undefined : hashSecret(pin) });
  if (isDemo) seedDemo(dbForProfile(p).sqlite);
  await setActiveCookie(p.id);
  if (requiresPin(p)) await unlock(p);
  revalidateAll();
  redirect("/");
}

/** SEC-02: renaming or deleting a PIN-protected profile requires it to be unlocked. */
async function requireUnlocked(id: string) {
  await assertSession();
  const p = getProfile(id);
  if (!p) redirect("/profiles?err=unknown");
  if (!(await isUnlocked(p))) redirect("/profiles?err=locked");
  return p;
}

export async function renameProfileAction(fd: FormData) {
  const p = await requireUnlocked(str(fd, "id"));
  const name = cleanName(str(fd, "name"));
  if (!name) redirect("/profiles?err=name"); // UI-01
  renameProfile(p.id, name);
  revalidateAll();
  redirect("/profiles?saved=1");
}

export async function deleteProfileAction(id: string) {
  const p = await requireUnlocked(id);
  if (listProfiles().length <= 1) redirect("/profiles?err=last");
  const active = await getActiveProfile();
  closeDb(profilePath(p));
  deleteProfile(p.id);
  await lock(p);
  clearFailures(`pin:${p.id}`);
  if (active.id === p.id) await setActiveCookie(listProfiles()[0].id);
  revalidateAll();
  redirect("/profiles");
}
