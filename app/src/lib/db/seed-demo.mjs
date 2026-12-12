// Realistic demo portfolio (Jan–Aug 2026). Used by `npm run seed:demo` and by
// "Start with demo data" when creating a profile in the app.
import { migrate } from "./ddl.mjs";

// [name, type, assetClass, institution, startInvested, startValue, monthlySip, monthlyReturn(avg), volatility, units?, price?]
const HOLDINGS = [
  ["HDFC Savings", "bank", "cash", "HDFC Bank", 0, 320000, 0, 0.003, 0.02],
  ["SBI Fixed Deposit", "fd", "debt", "SBI", 500000, 512000, 0, 0.0058, 0],
  ["Parag Parikh Flexi Cap", "mf", "equity", "Coin", 420000, 515000, 15000, 0.012, 0.045, 6120, 84.15],
  // Unit prices start near Sep-2026 market levels so the live overlay looks sane on the demo.
  ["Mirae Asset Large Cap", "mf", "equity", "Coin", 300000, 348000, 10000, 0.01, 0.04, 3000, 116],
  ["ICICI Short Term Debt", "mf", "debt", "Groww", 200000, 214000, 0, 0.0055, 0.004, 3242, 66],
  ["Reliance Industries", "stock", "equity", "Zerodha", 150000, 172000, 0, 0.009, 0.06, 150, 1150],
  ["TCS", "stock", "equity", "Zerodha", 120000, 108000, 0, 0.004, 0.05, 48, 2250],
  ["RBI Floating Rate Bond", "bond", "debt", "RBI Retail Direct", 200000, 205000, 0, 0.0065, 0],
  ["PPF", "ppf", "debt", "SBI", 650000, 780000, 12500, 0.0058, 0],
  ["EPF", "epf", "debt", "EPFO", 900000, 1080000, 18000, 0.0068, 0],
  ["NPS Tier 1", "nps", "hybrid", "HDFC Pension", 350000, 402000, 8000, 0.008, 0.02],
  ["Sovereign Gold Bond", "gold", "gold", "RBI", 180000, 262000, 0, 0.011, 0.035, 21, 12400],
];

// Live price links for the demo: name -> [priceSource, symbol]
const LIVE = {
  "Parag Parikh Flexi Cap": ["mfapi", "122639"], // Direct Growth
  "Mirae Asset Large Cap": ["mfapi", "118825"],
  "ICICI Short Term Debt": ["mfapi", "120754"],
  "Reliance Industries": ["yahoo", "RELIANCE.NS"],
  TCS: ["yahoo", "TCS.NS"],
  "Sovereign Gold Bond": ["gold_spot", null],
};

const MONTHS = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06", "2026-07", "2026-08"];

/**
 * Seeds `sqlite` (a better-sqlite3 Database) with the demo portfolio.
 * Returns false (and does nothing) if the database already has holdings and `reset` is false.
 */
export function seedDemo(sqlite, { reset = false } = {}) {
  migrate(sqlite);
  if (reset) {
    // OPS-05: also clear the tables that aren't reachable from holdings, or the fresh demo
    // inherits the previous portfolio's benchmark line and check-in streak.
    // (daily_values cascades from holdings.)
    sqlite.exec(
      "DELETE FROM price_cache; DELETE FROM snapshot_entries; DELETE FROM snapshots; DELETE FROM holdings; DELETE FROM settings; DELETE FROM market_history; DELETE FROM market_cache; DELETE FROM checkins;",
    );
  }
  const count = sqlite.prepare("SELECT COUNT(*) AS n FROM holdings").get().n;
  if (count > 0) return false;

  // Deterministic pseudo-random so the demo looks the same every time.
  let seed = 42;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const noise = (spread) => (rand() - 0.5) * 2 * spread;
  const now = new Date().toISOString();

  const insertHolding = sqlite.prepare(
    "INSERT INTO holdings (name, type, asset_class, institution, notes, is_active, created_at, price_source, symbol) VALUES (?, ?, ?, ?, NULL, 1, ?, ?, ?)",
  );
  const insertSnap = sqlite.prepare("INSERT INTO snapshots (month, note, created_at) VALUES (?, ?, ?)");
  const insertEntry = sqlite.prepare(
    "INSERT INTO snapshot_entries (snapshot_id, holding_id, invested, value, units, price) VALUES (?, ?, ?, ?, ?, ?)",
  );

  sqlite.transaction(() => {
    const ids = HOLDINGS.map((h) => {
      const [src, sym] = LIVE[h[0]] ?? [null, null];
      return insertHolding.run(h[0], h[1], h[2], h[3], now, src, sym).lastInsertRowid;
    });
    const state = HOLDINGS.map((h) => ({ invested: h[4], value: h[5], units: h[9] ?? null, price: h[10] ?? null }));

    MONTHS.forEach((month, mi) => {
      const note = mi === 3 ? "Annual bonus: extra ₹1L into Parag Parikh" : mi === 5 ? "Market dip — held steady" : null;
      const snapId = insertSnap.run(month, note, now).lastInsertRowid;

      HOLDINGS.forEach((h, i) => {
        const s = state[i];
        if (mi > 0) {
          const [, type, , , , , sip, ret, vol] = h;
          let r = ret + noise(vol);
          if (mi === 5 && (type === "mf" || type === "stock") && h[2] === "equity") r -= 0.05; // dip month
          let extra = sip;
          if (mi === 3 && h[0] === "Parag Parikh Flexi Cap") extra += 100000;
          if (type === "bank") {
            s.value = Math.round(s.value + 45000 + noise(30000)); // salary in, spending out
            s.invested = s.value;
          } else {
            if (s.units !== null) {
              s.price = Math.round(s.price * (1 + r) * 100) / 100;
              if (extra > 0) s.units = Math.round((s.units + extra / s.price) * 1000) / 1000;
              s.value = Math.round(s.units * s.price);
            } else {
              s.value = Math.round(s.value * (1 + r) + extra);
            }
            s.invested = Math.round(s.invested + extra);
          }
        } else if (h[1] === "bank") {
          s.invested = s.value;
        }
        insertEntry.run(snapId, ids[i], s.invested, s.value, s.units, s.price);
      });
    });

    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('app', ?)")
      .run(JSON.stringify({ targets: { equity: 55, debt: 30, cash: 5, hybrid: 5, gold: 5 }, monthlyExpenses: 65000 }));
  })();

  return true;
}

export const DEMO_SUMMARY = { holdings: HOLDINGS.length, months: MONTHS.length };
