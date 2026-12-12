import { sqliteTable, text, integer, real, uniqueIndex, primaryKey } from "drizzle-orm/sqlite-core";

export const holdings = sqliteTable("holdings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  // bank | fd | mf | stock | bond | ppf | epf | nps | gold | other
  type: text("type").notNull(),
  // cash | equity | debt | hybrid | gold | other
  assetClass: text("asset_class").notNull(),
  institution: text("institution"),
  notes: text("notes"),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  createdAt: text("created_at").notNull(),
  // Identifier at the price source: mfapi scheme code, Yahoo ticker (RELIANCE.NS), or null.
  symbol: text("symbol"),
  // mfapi | yahoo | gold_spot | null (no live price)
  priceSource: text("price_source"),
  // Optional recurring investment: amount per month and the day it lands (1-28).
  sipAmount: real("sip_amount"),
  sipDay: integer("sip_day"),
});

export const dailyValues = sqliteTable(
  "daily_values",
  {
    date: text("date").notNull(), // YYYY-MM-DD (IST)
    holdingId: integer("holding_id")
      .notNull()
      .references(() => holdings.id, { onDelete: "cascade" }),
    price: real("price"),
    value: real("value").notNull(),
    source: text("source").notNull(), // live | stale | backfill | snapshot
    invested: real("invested"), // cost basis that day — splits changes into new money vs market
  },
  (t) => [primaryKey({ columns: [t.date, t.holdingId] })],
);

export const marketCache = sqliteTable("market_cache", {
  symbol: text("symbol").primaryKey(),
  price: real("price"),
  dayChangePct: real("day_change_pct"),
  priceDate: text("price_date"),
  fetchedAt: text("fetched_at").notNull(),
});

export const marketHistory = sqliteTable(
  "market_history",
  {
    symbol: text("symbol").notNull(),
    date: text("date").notNull(),
    close: real("close").notNull(),
  },
  (t) => [primaryKey({ columns: [t.symbol, t.date] })],
);

export const checkins = sqliteTable("checkins", {
  date: text("date").primaryKey(),
});

export const priceCache = sqliteTable("price_cache", {
  holdingId: integer("holding_id")
    .primaryKey()
    .references(() => holdings.id, { onDelete: "cascade" }),
  price: real("price"),
  priceDate: text("price_date"),
  dayChangePct: real("day_change_pct"),
  fetchedAt: text("fetched_at").notNull(), // last attempt
  source: text("source").notNull(),
  error: text("error"), // error of the last attempt, null when it succeeded
  successAt: text("success_at"), // last successful refresh
});

export const snapshots = sqliteTable("snapshots", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  // "YYYY-MM"
  month: text("month").notNull().unique(),
  note: text("note"),
  createdAt: text("created_at").notNull(),
});

export const snapshotEntries = sqliteTable(
  "snapshot_entries",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    snapshotId: integer("snapshot_id")
      .notNull()
      .references(() => snapshots.id, { onDelete: "cascade" }),
    holdingId: integer("holding_id")
      .notNull()
      .references(() => holdings.id, { onDelete: "cascade" }),
    // Cumulative amount put in (cost basis). For bank/cash this equals value.
    invested: real("invested").notNull(),
    // Market value at month end.
    value: real("value").notNull(),
    units: real("units"),
    price: real("price"),
  },
  (t) => [uniqueIndex("snapshot_holding_idx").on(t.snapshotId, t.holdingId)],
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** Monthly reviews written by the local model, with the exact facts each one was given. */
export const reviews = sqliteTable("reviews", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  month: text("month").notNull(), // YYYY-MM the review is for
  createdAt: text("created_at").notNull(),
  model: text("model").notNull(),
  facts: text("facts").notNull(), // JSON ReviewFacts — what the model was told
  output: text("output").notNull(), // the review, Markdown
  actions: text("actions").notNull(), // JSON string[]
  unverified: text("unverified").notNull(), // JSON string[] — figures not found in the facts
  durationMs: integer("duration_ms").notNull(),
});

export type Holding = typeof holdings.$inferSelect;
export type Snapshot = typeof snapshots.$inferSelect;
export type SnapshotEntry = typeof snapshotEntries.$inferSelect;
export type PriceCacheRow = typeof priceCache.$inferSelect;

// Look-through (see src/lib/fund-portfolios.ts).
export const lookthroughLinks = sqliteTable("lookthrough_links", {
  key: text("key").primaryKey(), // mf:<scheme code> | ticker:<symbol> | fof:<normalised fund name>
  target: text("target"), // Groww scheme or stock id; null when not matched
  kind: text("kind").notNull(), // scheme | stock | etf | none
  name: text("name"),
  isin: text("isin"),
  method: text("method").notNull(), // code | symbol | name | manual | none
  checkedAt: text("checked_at").notNull(),
  error: text("error"),
});

export const fundPortfolios = sqliteTable("fund_portfolios", {
  growwId: text("groww_id").primaryKey(),
  name: text("name").notNull(),
  asOf: text("as_of"), // portfolio date (IST), YYYY-MM-DD
  rows: text("rows").notNull(), // JSON FundRow[] — the last good copy survives a failed refresh
  fetchedAt: text("fetched_at").notNull(), // last attempt
  successAt: text("success_at"),
  error: text("error"),
});
