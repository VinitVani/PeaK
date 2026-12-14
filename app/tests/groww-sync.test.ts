// The Groww sync, against an in-memory database: it must copy the engine's data exactly,
// remove what doesn't come from Groww, and change nothing when run twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "../src/lib/db/ddl.mjs";
import * as schema from "../src/lib/db/schema";
import { baseSymbol, returnKey, type GrowwMonthly } from "../src/lib/engine";
import { CALCULATED_NOTE, applySync, planSync } from "../src/lib/groww-sync";

function freshDb() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  migrate(sqlite);
  return drizzle(sqlite, { schema });
}

const month = (m: string, units: number, nav: number, invested: number) => ({ month: m, units, nav, invested, value: units * nav });

const DATA: GrowwMonthly = {
  source: "groww",
  as_of: "2024-03-15",
  statement: [],
  unmatched: [],
  funds: [
    { name: "Zeta Flexi Cap", kind: "mf", amfi_code: "101", asset_class: "equity", held: true, months: [month("2024-01", 10, 100, 1000), month("2024-02", 20, 110, 2000)] },
    { name: "Zeta Liquid", kind: "mf", amfi_code: "201", asset_class: "debt", held: false, months: [month("2024-01", 4, 2500, 10000), month("2024-02", 0, 2600, 0)] },
    { name: "Renamed ETF", kind: "stock", ticker: "NEWNAME.NS", aliases: ["NEWNAME", "OLDNAME"], asset_class: "international", held: true, months: [month("2024-02", 5, 200, 900)] },
  ],
};

const holding = (db: ReturnType<typeof freshDb>, values: Partial<typeof schema.holdings.$inferInsert> & { name: string; type: string }) =>
  db.insert(schema.holdings).values({ assetClass: "equity", createdAt: "2024-01-01", ...values }).returning().get();

test("a first sync creates every holding and month from Groww", () => {
  const db = freshDb();
  const result = applySync(db, DATA);
  assert.deepEqual({ created: result.created, removed: result.removed, months: result.monthsWritten, entries: result.entriesWritten }, { created: 3, removed: 0, months: 2, entries: 5 });

  const rows = db.select().from(schema.holdings).all();
  const byName = new Map(rows.map((h) => [h.name, h]));
  assert.equal(byName.get("Zeta Flexi Cap")!.symbol, "101");
  assert.equal(byName.get("Zeta Flexi Cap")!.priceSource, "mfapi");
  assert.equal(byName.get("Renamed ETF")!.symbol, "NEWNAME.NS");
  assert.equal(byName.get("Renamed ETF")!.assetClass, "equity"); // international counts as equity here
  assert.equal(byName.get("Zeta Liquid")!.isActive, false); // fully sold: kept for history, archived
  assert.ok(db.select().from(schema.snapshots).all().every((s) => s.note === CALCULATED_NOTE));
});

test("a second sync changes nothing", () => {
  const db = freshDb();
  applySync(db, DATA);
  const before = JSON.stringify([db.select().from(schema.holdings).all(), db.select().from(schema.snapshotEntries).all()]);
  const plan = planSync(db, DATA);
  assert.deepEqual([plan.toCreate.length, plan.toRemove.length, plan.replacedEntries, plan.monthsCreated.length], [0, 0, 0, 0]);
  applySync(db, DATA);
  assert.equal(JSON.stringify([db.select().from(schema.holdings).all(), db.select().from(schema.snapshotEntries).all()]), before);
});

test("holdings that don't come from Groww are removed with their history", () => {
  const db = freshDb();
  const bank = holding(db, { name: "Savings account", type: "bank", assetClass: "cash" });
  const snap = db.insert(schema.snapshots).values({ month: "2023-12", createdAt: "2023-12-31" }).returning().get();
  db.insert(schema.snapshotEntries).values({ snapshotId: snap.id, holdingId: bank.id, invested: 500, value: 500 }).run();

  const plan = planSync(db, DATA);
  assert.deepEqual(plan.toRemove.map((r) => r.name), ["Savings account"]);
  assert.deepEqual(plan.monthsRemoved, ["2023-12"]);
  applySync(db, DATA);
  assert.equal(db.select().from(schema.holdings).all().some((h) => h.type === "bank"), false);
  assert.deepEqual(db.select().from(schema.snapshots).all().map((s) => s.month).sort(), ["2024-01", "2024-02"]); // DATA-04: no empty month survives
});

test("an existing holding is matched by code or by any symbol it is known by, never duplicated", () => {
  const db = freshDb();
  const fund = holding(db, { name: "My flexi cap", type: "mf", symbol: "101", priceSource: "mfapi" });
  const etf = holding(db, { name: "Old ETF name", type: "stock", symbol: "OLDNAME.NS", priceSource: "yahoo" });
  const plan = planSync(db, DATA);
  assert.deepEqual(plan.matched.map((m) => m.holdingId).sort(), [fund.id, etf.id].sort());
  assert.deepEqual(plan.toCreate.map((f) => f.name), ["Zeta Liquid"]);
  applySync(db, DATA);
  assert.equal(db.select().from(schema.holdings).all().length, 3);
});

test("stocks are looked up by symbol whatever the exchange suffix or case", () => {
  assert.equal(baseSymbol("setfnif50.ns"), "SETFNIF50");
  assert.equal(returnKey.stock("RELIANCE.BO"), returnKey.stock("reliance"));
  assert.notEqual(returnKey.mf("101"), returnKey.stock("101"));
});
