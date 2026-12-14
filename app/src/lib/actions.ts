"use server";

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
import { backfillHistory, captureToday } from "./daily";
import { actionConn, closeDb, dbForProfile } from "./db";
import { seedDemo } from "./db/seed-demo.mjs";
import { clearEngineCache, engineGrowwMonthly, engineUploadReports } from "./engine";
import { applySync } from "./groww-sync";
import { DEFAULT_OLLAMA_URL } from "./ollama";
import { generateReview } from "./review";
import { clearManualLink, parseGrowwUrl, refreshLookThrough, setManualLink } from "./fund-portfolios";
import { refreshAllPrices } from "./prices";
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
import { ASSET_CLASSES, type Settings } from "./types";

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


function revalidateAll() {
  revalidatePath("/", "layout");
}

const profileChanged = (name: string) =>
  `The active profile changed to "${name}" in another tab, so nothing was saved. Switch back to the profile you were editing and try again.`;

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

/** The page to show when a sync fails, carrying the reason so the user sees what went wrong. */
const syncFailed = (kind: "engine" | "failed" | "upload", reason: string, preview = true) =>
  `/portfolio?${preview ? "sync=preview&" : ""}sync_error=${kind}&sync_reason=${encodeURIComponent(reason.slice(0, 400))}`;

/** First line of an error only: database errors list the row values (amounts) on the lines after. */
const errorLine = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0];

const MAX_REPORT_BYTES = 5_000_000;

/**
 * Sends the chosen Groww report files to the engine. Nothing in this profile changes here:
 * the engine checks the files and switches to them, then the sync preview shows what applying
 * them would do.
 */
export async function uploadGrowwAction(fd: FormData) {
  const { profile } = await actionConn(str(fd, "profileId"));
  if (profile.isDemo) redirect("/portfolio?sync_error=demo");
  const chosen = fd.getAll("reports").filter((f): f is File => f instanceof File && f.size > 0);
  if (chosen.length === 0) redirect(syncFailed("upload", "No files were chosen.", false));
  const tooBig = chosen.find((f) => f.size > MAX_REPORT_BYTES);
  if (tooBig) redirect(syncFailed("upload", `${tooBig.name} is larger than 5 MB, which no Groww report should be.`, false));

  const files = await Promise.all(chosen.map(async (f) => ({ name: f.name, content_b64: Buffer.from(await f.arrayBuffer()).toString("base64") })));
  const res = await engineUploadReports(files);
  if (!res.ok) {
    console.error("[groww upload]", res.reason);
    redirect(syncFailed("upload", res.reason, false));
  }
  clearEngineCache();
  revalidateAll();
  redirect(`/portfolio?sync=preview&uploaded=${chosen.length}#groww-sync`);
}

/**
 * Makes this profile's holdings and monthly history match the engine's Groww data.
 * The plan is recomputed here from a fresh engine call; nothing from the form is trusted.
 */
export async function syncGrowwAction(fd: FormData) {
  const { db, profile } = await actionConn(str(fd, "profileId"));
  if (profile.isDemo) redirect("/portfolio?sync_error=demo");
  const res = await engineGrowwMonthly();
  if (!res.ok) {
    console.error("[groww sync] engine:", res.reason);
    redirect(syncFailed("engine", res.reason));
  }

  let result;
  try {
    result = applySync(db, res.data);
  } catch (e) {
    console.error("[groww sync] apply failed:", e);
    redirect(syncFailed("failed", errorLine(e)));
  }
  // Today's NAVs and closes, so every page values holdings live straight away.
  try {
    await refreshAllPrices(db);
  } catch {
    // Prices refresh again on the next scheduled run or the Refresh prices button.
  }
  await captureToday(db);
  clearEngineCache();
  revalidateAll();
  redirect(`/portfolio?synced=${result.monthsWritten}`);
}

export async function rebuildHistory(fd: FormData) {
  const { db } = await actionConn(str(fd, "profileId"));
  await backfillHistory(db);
  revalidateAll();
  redirect("/settings?history=1");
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
