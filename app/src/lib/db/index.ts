import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { redirect } from "next/navigation";
import { AccessError, hasAccount, isUnlocked, readSession } from "../auth";
import { getActiveProfile, getProfile, profilePath, type Profile } from "../profiles";
import { SCHEMA_VERSION, migrate } from "./ddl.mjs";
import * as schema from "./schema";

type Conn = { sqlite: Database.Database; db: ReturnType<typeof drizzle<typeof schema>>; schemaVersion: number };

// One connection per database file, shared across HMR reloads in dev.
const conns: Map<string, Conn> = ((globalThis as { __peakConns?: Map<string, Conn> }).__peakConns ??= new Map());

export function openDb(filePath: string): Conn {
  const existing = conns.get(filePath);
  if (existing) {
    // A connection opened by an older build of this module may predate new columns.
    if (existing.schemaVersion !== SCHEMA_VERSION) {
      migrate(existing.sqlite);
      existing.schemaVersion = SCHEMA_VERSION;
    }
    return existing;
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const sqlite = new Database(filePath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  migrate(sqlite);
  const conn: Conn = { sqlite, db: drizzle(sqlite, { schema }), schemaVersion: SCHEMA_VERSION };
  conns.set(filePath, conn);
  return conn;
}

export function closeDb(filePath: string) {
  const c = conns.get(filePath);
  if (!c) return;
  c.sqlite.close();
  conns.delete(filePath);
}

/**
 * Unchecked handle — only for code that runs outside a request (scheduler, seeding) or
 * that performs its own access check. SEC-09: refuses profiles no longer in the registry,
 * so a race with deletion can't recreate an orphaned database file.
 */
export function dbForProfile(p: Profile): Conn {
  if (!getProfile(p.id)) throw new Error(`Profile "${p.id}" no longer exists`);
  return openDb(profilePath(p));
}

/**
 * The request's profile and database, after enforcing the security rules:
 * an account must exist, the request must carry a valid session, and a
 * PIN-protected profile must have been unlocked. Throws AccessError otherwise.
 * Use in route handlers; pages use pageConn() and actions use actionConn().
 */
export async function activeConn(): Promise<Conn & { profile: Profile }> {
  if (!hasAccount()) throw new AccessError("no-account");
  if (!(await readSession())) throw new AccessError("no-session");
  const profile = await getActiveProfile();
  if (!(await isUnlocked(profile))) throw new AccessError("locked");
  return { ...dbForProfile(profile), profile };
}

/** Drizzle handle for the profile selected by the request's cookie (access-checked, throws). */
export async function activeDb() {
  return (await activeConn()).db;
}

function redirectFor(e: AccessError): never {
  redirect(e.reason === "no-account" ? "/signup" : e.reason === "no-session" ? "/login" : "/");
}

/**
 * For gated pages (OPS-01 / UI-02). Signed-out requests are redirected; a locked profile
 * returns null so the page renders nothing while the layout shows the PIN screen —
 * instead of throwing and logging an error on every locked page view.
 */
export async function pageConn(): Promise<(Conn & { profile: Profile }) | null> {
  try {
    return await activeConn();
  } catch (e) {
    if (e instanceof AccessError) {
      if (e.reason === "locked") return null;
      redirectFor(e);
    }
    throw e;
  }
}

/**
 * For server actions. An expired session or locked profile redirects (UI-02) instead of
 * crashing to the error page. SEC-04: when the form says which profile it was rendered
 * for and that isn't the active one, the action is refused.
 */
export async function actionConn(expectedProfileId?: string | null): Promise<Conn & { profile: Profile }> {
  let conn: Conn & { profile: Profile };
  try {
    conn = await activeConn();
  } catch (e) {
    if (e instanceof AccessError) redirectFor(e);
    throw e;
  }
  if (expectedProfileId !== undefined && expectedProfileId !== conn.profile.id) redirect("/profiles?notice=switched");
  return conn;
}

export type Db = Conn["db"];
export * from "./schema";
