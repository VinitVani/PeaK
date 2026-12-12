import fs from "node:fs";

/** Thrown when a data file is unreadable and no valid backup exists. The app refuses to guess. */
export class CorruptDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptDataError";
  }
}

function writeAtomic(file: string, text: string, mode: number) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.renameSync(tmp, file);
}

/**
 * Atomic JSON write (SEC-03 / SEC-14): write a temp file, then rename over the target,
 * so a crash or full disk can never leave a truncated file. `<file>.bak` mirrors the
 * latest good version, so restoring after outside damage loses no recent change.
 */
export function writeJsonAtomic(file: string, data: unknown, { backup = true, mode = 0o600 }: { backup?: boolean; mode?: number } = {}) {
  const text = JSON.stringify(data, null, 2) + "\n";
  writeAtomic(file, text, mode);
  if (backup) writeAtomic(`${file}.bak`, text, mode);
}

/** Reads and validates a JSON file, falling back to (and restoring from) `<file>.bak`. */
export function readJsonWithBackup<T>(file: string, valid: (v: unknown) => v is T): T {
  const read = (f: string): T | null => {
    try {
      const v: unknown = JSON.parse(fs.readFileSync(f, "utf8"));
      return valid(v) ? v : null;
    } catch {
      return null;
    }
  };
  const main = read(file);
  if (main) return main;
  const bak = fs.existsSync(`${file}.bak`) ? read(`${file}.bak`) : null;
  if (bak) {
    writeJsonAtomic(file, bak, { backup: false });
    return bak;
  }
  throw new CorruptDataError(`${file} is unreadable and has no valid backup. Restore it from a backup (see README → Recovery) — PeaK won't guess its contents.`);
}
