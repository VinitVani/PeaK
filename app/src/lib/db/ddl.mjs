// Shared by the app (src/lib/db/index.ts) and scripts/seed-demo.mjs.
export const DDL = `
CREATE TABLE IF NOT EXISTS holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  asset_class TEXT NOT NULL,
  institution TEXT,
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  symbol TEXT,
  price_source TEXT,
  sip_amount REAL,
  sip_day INTEGER
);
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  month TEXT NOT NULL UNIQUE,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  snapshot_id INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  holding_id INTEGER NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  invested REAL NOT NULL,
  value REAL NOT NULL,
  units REAL,
  price REAL
);
CREATE UNIQUE INDEX IF NOT EXISTS snapshot_holding_idx ON snapshot_entries(snapshot_id, holding_id);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS price_cache (
  holding_id INTEGER PRIMARY KEY REFERENCES holdings(id) ON DELETE CASCADE,
  price REAL,
  price_date TEXT,
  day_change_pct REAL,
  fetched_at TEXT NOT NULL,
  source TEXT NOT NULL,
  error TEXT,
  success_at TEXT
);
-- One valuation per holding per calendar day (IST).
--   source: 'live' (fresh price), 'stale' (refresh failed, last good price reused),
--           'backfill' (reconstructed from price history), 'snapshot' (monthly value).
--   invested: cost basis on that day, so changes can be split into new money vs market.
CREATE TABLE IF NOT EXISTS daily_values (
  date TEXT NOT NULL,
  holding_id INTEGER NOT NULL REFERENCES holdings(id) ON DELETE CASCADE,
  price REAL,
  value REAL NOT NULL,
  source TEXT NOT NULL,
  invested REAL,
  PRIMARY KEY (date, holding_id)
);
CREATE TABLE IF NOT EXISTS market_cache (
  symbol TEXT PRIMARY KEY,
  price REAL,
  day_change_pct REAL,
  price_date TEXT,
  fetched_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS market_history (
  symbol TEXT NOT NULL,
  date TEXT NOT NULL,
  close REAL NOT NULL,
  PRIMARY KEY (symbol, date)
);
CREATE TABLE IF NOT EXISTS checkins (
  date TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  month TEXT NOT NULL,
  created_at TEXT NOT NULL,
  model TEXT NOT NULL,
  facts TEXT NOT NULL,
  output TEXT NOT NULL,
  actions TEXT NOT NULL,
  unverified TEXT NOT NULL,
  duration_ms INTEGER NOT NULL
);
-- Look-through: which Groww fund/stock each holding maps to, and each fund's portfolio.
--   key: 'mf:<AMFI scheme code>' | 'ticker:<NSE/BSE symbol>' | 'fof:<normalised fund name>'
--   kind: 'scheme' | 'stock' | 'etf' | 'none' (not matched — the holding stays whole)
--   method: 'code' | 'symbol' | 'name' | 'manual' | 'none'
CREATE TABLE IF NOT EXISTS lookthrough_links (
  key TEXT PRIMARY KEY,
  target TEXT,
  kind TEXT NOT NULL,
  name TEXT,
  isin TEXT,
  method TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  error TEXT
);
CREATE TABLE IF NOT EXISTS fund_portfolios (
  groww_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  as_of TEXT,
  rows TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  success_at TEXT,
  error TEXT
);
`;

// Bump whenever DDL or the column checks below change, so connections cached
// across dev HMR reloads get re-migrated instead of reusing a stale schema.
// v5 — the reviews table (created by the DDL above; the bump re-runs it on cached connections).
// v6 — lookthrough_links + fund_portfolios (fund look-through).
export const SCHEMA_VERSION = 6;

const hasColumn = (sqlite, table, column) =>
  sqlite.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);

/** Creates missing tables and adds columns introduced after the first release. Idempotent. */
export function migrate(sqlite) {
  sqlite.exec(DDL);
  if (!hasColumn(sqlite, "holdings", "symbol")) sqlite.exec("ALTER TABLE holdings ADD COLUMN symbol TEXT");
  if (!hasColumn(sqlite, "holdings", "price_source")) sqlite.exec("ALTER TABLE holdings ADD COLUMN price_source TEXT");
  if (!hasColumn(sqlite, "holdings", "sip_amount")) sqlite.exec("ALTER TABLE holdings ADD COLUMN sip_amount REAL");
  if (!hasColumn(sqlite, "holdings", "sip_day")) sqlite.exec("ALTER TABLE holdings ADD COLUMN sip_day INTEGER");

  // v4 — DAILY-04: remember when a price last refreshed successfully.
  if (!hasColumn(sqlite, "price_cache", "success_at")) {
    sqlite.exec("ALTER TABLE price_cache ADD COLUMN success_at TEXT");
    sqlite.exec("UPDATE price_cache SET success_at = fetched_at WHERE price IS NOT NULL AND error IS NULL");
  }

  // v4 — DAILY-02 / CALC-01 / CALC-02: cost basis per day, so flows aren't read as market moves.
  if (!hasColumn(sqlite, "daily_values", "invested")) {
    sqlite.exec("ALTER TABLE daily_values ADD COLUMN invested REAL");
  }
  // Backfilled rows were valued with the latest monthly units, so pair them with the
  // latest cost basis; live/snapshot rows use the cost basis of their own month.
  sqlite.exec(`
    UPDATE daily_values SET invested = COALESCE((
      SELECT e.invested FROM snapshot_entries e JOIN snapshots s ON s.id = e.snapshot_id
      WHERE e.holding_id = daily_values.holding_id
        AND (daily_values.source = 'backfill' OR s.month <= substr(daily_values.date, 1, 7))
      ORDER BY s.month DESC LIMIT 1
    ), value)
    WHERE invested IS NULL
  `);
}
