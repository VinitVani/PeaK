import { eq } from "drizzle-orm";
import { settings, type Db } from "./db";
import { DEFAULT_SETTINGS, type Settings } from "./types";

/** Reads the profile's settings blob from a specific database handle. */
export function readSettings(db: Db): Settings {
  const row = db.select().from(settings).where(eq(settings.key, "app")).get();
  if (!row) return DEFAULT_SETTINGS;
  try {
    return { ...DEFAULT_SETTINGS, ...(JSON.parse(row.value) as Partial<Settings>) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function writeSettings(db: Db, value: Settings) {
  db.insert(settings)
    .values({ key: "app", value: JSON.stringify(value) })
    .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(value) } })
    .run();
}

/**
 * Small internal key/value state kept apart from user settings, so saving the Settings
 * form can never wipe it (e.g. when the daily job last ran, the last Telegram error).
 */
export type MetaKey = "lastDailyRun" | "telegramLastError";

export function readMeta(db: Db, key: MetaKey): string | null {
  return db.select().from(settings).where(eq(settings.key, `meta:${key}`)).get()?.value ?? null;
}

export function writeMeta(db: Db, key: MetaKey, value: string | null) {
  if (value === null) {
    db.delete(settings).where(eq(settings.key, `meta:${key}`)).run();
    return;
  }
  db.insert(settings)
    .values({ key: `meta:${key}`, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}

/** "HH:MM" with a real hour and minute (SEC-11). */
export const isValidTime = (s: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
