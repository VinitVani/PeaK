import fs from "node:fs";
import path from "node:path";
import { cookies } from "next/headers";
import { readJsonWithBackup, writeJsonAtomic } from "./fsutil";

/**
 * A profile is an isolated portfolio: its own SQLite file with its own holdings,
 * snapshots, settings and price cache. The registry is a small JSON file; the
 * active profile is remembered in a cookie. Non-demo profiles require a PIN.
 */
export type Profile = {
  id: string;
  name: string;
  file: string;
  createdAt: string;
  /** Demo profiles hold sample data and need no PIN. */
  isDemo?: boolean;
  pinHash?: string;
  pinSalt?: string;
};

/** The only profile fields that may ever be sent to the browser (SEC-01). */
export type PublicProfile = { id: string; name: string; isDemo: boolean };

// OPS-02: these paths are resolved at runtime; tell Turbopack not to trace the project from them.
export const DATA_DIR = process.env.PEAK_DATA_DIR ?? path.join(/*turbopackIgnore: true*/ process.cwd(), "data");
const REGISTRY = path.join(/*turbopackIgnore: true*/ DATA_DIR, "profiles.json");
export const PROFILE_COOKIE = "peak_profile";
const LEGACY_FILE = "peak.db";

const isProfileList = (v: unknown): v is Profile[] =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((p) => p && typeof p === "object" && typeof p.id === "string" && typeof p.name === "string" && typeof p.file === "string");

function writeRegistry(list: Profile[]) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeJsonAtomic(REGISTRY, list);
}

export function listProfiles(): Profile[] {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(REGISTRY)) {
    // SEC-03: a damaged registry is restored from its backup or refused — never rebuilt.
    const list = readJsonWithBackup(REGISTRY, isProfileList);
    // Registries written before the flag existed: only the adopted legacy "demo" database was a demo.
    return list.map((p) => (p.isDemo === undefined ? { ...p, isDemo: p.id === "demo" && p.file === LEGACY_FILE } : p));
  }
  // First run. The first profile is always a real, PIN-protected one.
  const initial: Profile[] = [{ id: "main", name: "My portfolio", file: LEGACY_FILE, createdAt: new Date().toISOString(), isDemo: false }];
  writeJsonAtomic(REGISTRY, initial, { backup: false });
  return initial;
}

export function toPublicProfile(p: Profile): PublicProfile {
  return { id: p.id, name: p.name, isDemo: !!p.isDemo };
}

export function getProfile(id: string): Profile | null {
  return listProfiles().find((p) => p.id === id) ?? null;
}

export function profilePath(p: Profile): string {
  return path.join(/*turbopackIgnore: true*/ DATA_DIR, p.file);
}

/** Profile chosen by the cookie, falling back to the first one. */
export async function getActiveProfile(): Promise<Profile> {
  const all = listProfiles();
  const id = (await cookies()).get(PROFILE_COOKIE)?.value;
  return all.find((p) => p.id === id) ?? all[0];
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 24) || "profile"
  );
}

export function createProfile(name: string, opts: { isDemo?: boolean; pin?: { hash: string; salt: string } } = {}): Profile {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Profile name is required");
  const list = listProfiles();
  let id = slugify(trimmed);
  // Also avoid reusing the id of a database file left on disk.
  while (list.some((p) => p.id === id) || fs.existsSync(path.join(/*turbopackIgnore: true*/ DATA_DIR, "profiles", `${id}.db`))) {
    id = `${slugify(trimmed)}-${Math.random().toString(36).slice(2, 6)}`;
  }
  fs.mkdirSync(path.join(/*turbopackIgnore: true*/ DATA_DIR, "profiles"), { recursive: true });
  const p: Profile = {
    id,
    name: trimmed,
    file: `profiles/${id}.db`,
    createdAt: new Date().toISOString(),
    isDemo: !!opts.isDemo,
    ...(opts.pin ? { pinHash: opts.pin.hash, pinSalt: opts.pin.salt } : {}),
  };
  writeRegistry([...list, p]);
  return p;
}

export function updateProfile(id: string, patch: Partial<Profile>) {
  writeRegistry(listProfiles().map((p) => (p.id === id ? { ...p, ...patch } : p)));
}

export function renameProfile(id: string, name: string) {
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Profile name is required");
  updateProfile(id, { name: trimmed });
}

/** Removes the registry entry and deletes the database file. Refuses to delete the last profile. */
export function deleteProfile(id: string) {
  const list = listProfiles();
  if (list.length <= 1) throw new Error("You can't delete the only profile");
  const p = list.find((x) => x.id === id);
  if (!p) return;
  writeRegistry(list.filter((x) => x.id !== id));
  const file = profilePath(p);
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
}
