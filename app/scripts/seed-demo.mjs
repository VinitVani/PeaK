// Seeds a profile's database with the demo portfolio.
// Run: npm run seed:demo              (seeds the legacy/first database, data/peak.db, if empty)
//      npm run seed:demo -- --reset   (wipe it and re-seed)
//      PEAK_DB=data/profiles/xyz.db npm run seed:demo   (target another profile's file)
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { DEMO_SUMMARY, seedDemo } from "../src/lib/db/seed-demo.mjs";

const DATA_DIR = process.env.PEAK_DATA_DIR ?? path.join(process.cwd(), "data");
const DB_PATH = process.env.PEAK_DB ?? path.join(DATA_DIR, "peak.db");
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("foreign_keys = ON");

const seeded = seedDemo(db, { reset: process.argv.includes("--reset") });
if (seeded) {
  console.log(`Seeded ${DEMO_SUMMARY.holdings} holdings × ${DEMO_SUMMARY.months} months into ${DB_PATH}`);
} else {
  console.log(`${DB_PATH} already has holdings. Re-run with --reset to replace them with demo data.`);
}
