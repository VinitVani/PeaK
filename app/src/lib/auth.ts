import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { readJsonWithBackup, writeJsonAtomic } from "./fsutil";
import { DATA_DIR, type Profile } from "./profiles";

/**
 * Local owner account + per-profile PINs.
 *  - One account, stored scrypt-hashed in data/auth.json with a random signing secret.
 *  - Sessions and profile unlocks are HMAC-signed cookies carrying a `version`; bumping
 *    the version (sign-out, password change) revokes every outstanding token (SEC-05).
 *  - Unlock tokens are bound to the profile's PIN hash and creation time, so a PIN
 *    change or a delete + recreate with the same id invalidates them (SEC-05 / SEC-07).
 *  - Brute-force backoff is bucketed per trusted device (SEC-06).
 */

const AUTH_FILE = path.join(/*turbopackIgnore: true*/ DATA_DIR, "auth.json");
export const SESSION_COOKIE = "peak_session";
const DEVICE_COOKIE = "peak_device";
const SESSION_DAYS = 30;
const UNLOCK_HOURS = 8;
const DEVICE_DAYS = 365;
export const PIN_RE = /^\d{4,6}$/;

type AuthUser = { username: string; hash: string; salt: string; createdAt: string };
type AuthFile = { secret: string; version?: number; user: AuthUser | null };

const isAuthFile = (v: unknown): v is AuthFile =>
  !!v && typeof v === "object" && typeof (v as AuthFile).secret === "string" && (v as AuthFile).secret.length >= 32 && "user" in v;

function readAuth(): AuthFile {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  // SEC-14: a damaged auth file is restored from its backup or refused — never silently reset.
  if (fs.existsSync(AUTH_FILE)) return readJsonWithBackup(AUTH_FILE, isAuthFile);
  const fresh: AuthFile = { secret: randomBytes(32).toString("hex"), version: 1, user: null };
  writeJsonAtomic(AUTH_FILE, fresh, { backup: false });
  return fresh;
}

const writeAuth = (a: AuthFile) => writeJsonAtomic(AUTH_FILE, a);
const currentVersion = (a = readAuth()) => a.version ?? 1;

function bumpVersion() {
  const a = readAuth();
  a.version = currentVersion(a) + 1;
  writeAuth(a);
}

// ---------- Hashing ----------

export function hashSecret(secret: string, salt = randomBytes(16).toString("hex")): { hash: string; salt: string } {
  return { hash: scryptSync(secret, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex"), salt };
}

export function verifySecret(secret: string, hash: string, salt: string): boolean {
  const a = Buffer.from(hashSecret(secret, salt).hash, "hex");
  const b = Buffer.from(hash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------- Signed tokens ----------

function sign(payload: string): string {
  return createHmac("sha256", readAuth().secret).update(payload).digest("base64url");
}

function makeToken(data: Record<string, unknown>, ttlMs: number): string {
  const payload = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + ttlMs })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function readToken<T extends { exp: number }>(token: string | undefined): T | null {
  if (!token) return null;
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = sign(payload);
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as T;
    return data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

const cookieOpts = (maxAgeSec: number) => ({ path: "/", httpOnly: true, sameSite: "lax" as const, maxAge: maxAgeSec });

// ---------- Account ----------

export function hasAccount(): boolean {
  return readAuth().user !== null;
}

export function createAccount(username: string, password: string) {
  const a = readAuth();
  if (a.user) throw new Error("An account already exists — sign in instead");
  const u = username.trim();
  if (u.length < 2 || u.length > 40) throw new Error("Username must be 2–40 characters");
  if (password.length < 8) throw new Error("Password must be at least 8 characters");
  if (password.length > 256) throw new Error("Password must be at most 256 characters");
  const { hash, salt } = hashSecret(password);
  a.user = { username: u, hash, salt, createdAt: new Date().toISOString() };
  a.version = currentVersion(a);
  writeAuth(a);
}

export function verifyAccount(username: string, password: string): boolean {
  const u = readAuth().user;
  if (!u || u.username.toLowerCase() !== username.trim().toLowerCase() || password.length > 256) return false;
  return verifySecret(password, u.hash, u.salt);
}

/** SEC-14: change the password. Revokes every existing session and unlock. */
export function changePassword(current: string, next: string) {
  const a = readAuth();
  if (!a.user) throw new Error("No account");
  if (!verifySecret(current, a.user.hash, a.user.salt)) throw new Error("Current password is incorrect.");
  if (next.length < 8) throw new Error("New password must be at least 8 characters.");
  if (next.length > 256) throw new Error("New password must be at most 256 characters.");
  a.user = { ...a.user, ...hashSecret(next) };
  a.version = currentVersion(a) + 1;
  writeAuth(a);
}

// ---------- Password reset ----------

/**
 * "Forgot password" for a machine with no email: the code is written to a file in the
 * data directory (and the server log), so resetting proves access to this Mac — the same
 * bar as deleting auth.json, without losing the account. One code at a time, in memory,
 * 15 minutes, burned after 5 wrong tries. Reset revokes every session and unlock.
 */
export const RESET_FILE = path.join(/*turbopackIgnore: true*/ DATA_DIR, "password-reset.txt");
const RESET_MINUTES = 15;
const RESET_MAX_TRIES = 5;
const RESET_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

type ResetCode = { code: string; exp: number; tries: number };
const resetStore: { current: ResetCode | null } = ((globalThis as { __peakReset?: { current: ResetCode | null } }).__peakReset ??= { current: null });

const normalizeCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

function clearResetCode() {
  resetStore.current = null;
  fs.rmSync(RESET_FILE, { force: true });
}

/** Issues (or re-issues the still-valid) reset code and writes it to RESET_FILE. */
export function requestPasswordReset() {
  const a = readAuth();
  if (!a.user) throw new Error("No account");
  let r = resetStore.current;
  if (!r || r.exp <= Date.now() || r.tries >= RESET_MAX_TRIES) {
    const bytes = randomBytes(8);
    const code = Array.from(bytes, (b) => RESET_ALPHABET[b % RESET_ALPHABET.length]).join("");
    r = resetStore.current = { code, exp: Date.now() + RESET_MINUTES * 60000, tries: 0 };
  }
  const shown = `${r.code.slice(0, 4)}-${r.code.slice(4)}`;
  const until = new Date(r.exp).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
  fs.writeFileSync(
    RESET_FILE,
    `PeaK password reset\n\nUsername: ${a.user.username}\nCode:     ${shown}\nValid until ${until}. This file is deleted once the password is reset.\n`,
    { mode: 0o600 },
  );
  console.log(`[peak] Password reset code for ${a.user.username}: ${shown} (valid until ${until}; also in ${RESET_FILE})`);
}

/** Sets a new password if `code` matches the current reset code. Returns the username. */
export function resetPassword(code: string, next: string): string {
  const r = resetStore.current;
  if (!r || r.exp <= Date.now() || r.tries >= RESET_MAX_TRIES) {
    clearResetCode();
    throw new Error("This code has expired. Request a new one.");
  }
  const given = Buffer.from(normalizeCode(code));
  const want = Buffer.from(r.code);
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    r.tries += 1;
    throw new Error(r.tries >= RESET_MAX_TRIES ? "Too many wrong codes. Request a new one." : "That code isn't right.");
  }
  if (next.length < 8) throw new Error("New password must be at least 8 characters.");
  if (next.length > 256) throw new Error("New password must be at most 256 characters.");
  const a = readAuth();
  if (!a.user) throw new Error("No account");
  a.user = { ...a.user, ...hashSecret(next) };
  a.version = currentVersion(a) + 1;
  writeAuth(a);
  clearResetCode();
  return a.user.username;
}

// ---------- Session ----------

/** AUTH-01: the session always carries the stored username, whatever case was typed. */
export async function startSession() {
  const a = readAuth();
  if (!a.user) throw new Error("No account");
  (await cookies()).set(SESSION_COOKIE, makeToken({ u: a.user.username, v: currentVersion(a) }, SESSION_DAYS * 86400000), cookieOpts(SESSION_DAYS * 86400));
}

export async function readSession(): Promise<{ username: string } | null> {
  const t = readToken<{ u: string; v?: number; exp: number }>((await cookies()).get(SESSION_COOKIE)?.value);
  if (!t) return null;
  const a = readAuth();
  if (!a.user || a.user.username !== t.u || t.v !== currentVersion(a)) return null;
  return { username: a.user.username };
}

/** Signs out everywhere: bumps the version (revoking all sessions and unlocks) and clears cookies. */
export async function endSession() {
  bumpVersion();
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
  for (const c of jar.getAll()) if (c.name.startsWith("peak_unlock_")) jar.delete(c.name);
}

// ---------- Trusted devices (SEC-06) ----------

/**
 * Brute-force bucket for this client. Browsers that have signed in before carry a signed
 * device cookie and get their own bucket, so failures from unknown clients can't lock the
 * owner out of their usual browser. Unknown clients share one stricter bucket.
 */
export async function loginBucket(scope = "login"): Promise<string> {
  const t = readToken<{ d: string; exp: number }>((await cookies()).get(DEVICE_COOKIE)?.value);
  return t?.d ? `${scope}:device:${t.d}` : `${scope}:anon`;
}

export async function rememberDevice() {
  const jar = await cookies();
  if (readToken<{ d: string; exp: number }>(jar.get(DEVICE_COOKIE)?.value)?.d) return;
  jar.set(DEVICE_COOKIE, makeToken({ d: randomBytes(12).toString("hex") }, DEVICE_DAYS * 86400000), cookieOpts(DEVICE_DAYS * 86400));
}

// ---------- Profile PINs ----------

export const requiresPin = (p: Profile) => !p.isDemo;
export const hasPin = (p: Profile) => !!p.pinHash && !!p.pinSalt;
const unlockCookie = (id: string) => `peak_unlock_${id}`;
/** Binds an unlock to this exact PIN and profile incarnation. */
const pinKey = (p: Profile) => createHash("sha256").update(`${p.pinHash}:${p.pinSalt}:${p.createdAt}`).digest("base64url").slice(0, 22);

export async function isUnlocked(p: Profile): Promise<boolean> {
  if (!requiresPin(p)) return true;
  if (!hasPin(p)) return false; // must set a PIN first
  const t = readToken<{ p: string; k: string; v: number; exp: number }>((await cookies()).get(unlockCookie(p.id))?.value);
  return !!t && t.p === p.id && t.k === pinKey(p) && t.v === currentVersion();
}

export async function unlock(p: Profile) {
  (await cookies()).set(unlockCookie(p.id), makeToken({ p: p.id, k: pinKey(p), v: currentVersion() }, UNLOCK_HOURS * 3600000), cookieOpts(UNLOCK_HOURS * 3600));
}

export async function lock(p: Pick<Profile, "id">) {
  (await cookies()).delete(unlockCookie(p.id));
}

// ---------- Brute-force backoff ----------

type Attempt = { fails: number; until: number };
const attempts: Map<string, Attempt> = ((globalThis as { __peakAttempts?: Map<string, Attempt> }).__peakAttempts ??= new Map());

/** Returns seconds to wait if the key is currently locked out, else 0. */
export function lockoutSeconds(key: string): number {
  const a = attempts.get(key);
  return a && a.until > Date.now() ? Math.ceil((a.until - Date.now()) / 1000) : 0;
}

export function recordFailure(key: string) {
  const a = attempts.get(key) ?? { fails: 0, until: 0 };
  a.fails += 1;
  // 5 free tries, then 30s · 2^(n-5): 30s, 60s, 120s… capped at 15 minutes.
  if (a.fails >= 5) a.until = Date.now() + Math.min(15 * 60, 30 * 2 ** (a.fails - 5)) * 1000;
  attempts.set(key, a);
}

export function clearFailures(key: string) {
  attempts.delete(key);
}

export class AccessError extends Error {
  constructor(public readonly reason: "no-account" | "no-session" | "locked") {
    super(reason);
  }
}
