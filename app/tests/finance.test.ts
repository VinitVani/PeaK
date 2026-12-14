// The money maths the dashboard does itself. Each expected number is worked out by hand
// in the comment beside it, not copied from the code's output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPortfolio, periodReturnPct, xirr, type EntryRow, type HoldingMeta } from "../src/lib/finance";

const near = (actual: number | null, expected: number, tolerance = 1e-6) => {
  assert.ok(actual !== null && Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`);
};

const fund: HoldingMeta = { id: 1, name: "Fund", type: "mf", assetClass: "equity", institution: "Groww", isActive: true };
const entry = (month: string, units: number, price: number, invested: number): EntryRow => ({ month, holdingId: 1, units, price, value: units * price, invested });

test("xirr: 1,000 becoming 1,100 a year later is 10% a year", () => {
  const start = new Date(2024, 0, 1);
  const end = new Date(start.getTime() + 365.25 * 86400000);
  near(xirr([{ date: start, amount: -1000 }, { date: end, amount: 1100 }]), 0.1);
});

test("xirr: needs money both in and out", () => {
  assert.equal(xirr([{ date: new Date(2024, 0, 1), amount: -1000 }]), null);
  assert.equal(xirr([{ date: new Date(2024, 0, 1), amount: -1000 }, { date: new Date(2024, 6, 1), amount: -500 }]), null);
});

test("periodReturnPct: 10% a year over two years is 21%", () => {
  near(periodReturnPct(0.1, 2 * 365.25), 21);
});

test("a SIP in a flat market is new money, not a gain", () => {
  // Jan: 100 units at 10 = 1,000. Feb: 50 more units bought at 10 = 1,500. The price did not move.
  const p = buildPortfolio([fund], [entry("2024-01", 100, 10, 1000), entry("2024-02", 150, 10, 1500)]);
  near(p.monthContribution, 500);
  near(p.monthMarketGain, 0);
  near(p.monthMarketPct, 0);
  near(p.monthChangePct, 50); // the raw value change does include the new money
  near(p.holdings[0].monthChange, 0);
});

test("a price rise with no new money is all market movement", () => {
  // 100 units go from 10 to 11: +100 on 1,000 = +10%.
  const p = buildPortfolio([fund], [entry("2024-01", 100, 10, 1000), entry("2024-02", 100, 11, 1000)]);
  near(p.monthContribution, 0);
  near(p.monthMarketGain, 100);
  near(p.monthMarketPct, 10);
  near(p.totalGainPct, 10);
});

test("a holding with no cost is left out of the gain percentage", () => {
  // Costed: 1,000 invested, worth 1,100 (+10%). The free shares add value but no cost.
  const gift: HoldingMeta = { ...fund, id: 2, name: "Gift" };
  const p = buildPortfolio([fund, gift], [entry("2024-01", 100, 11, 1000), { ...entry("2024-01", 10, 50, 0), holdingId: 2 }]);
  near(p.totalGainPct, 10);
});

test("a sold holding leaves the current view and its cost leaves invested", () => {
  const p = buildPortfolio([fund], [entry("2024-01", 100, 10, 1000), entry("2024-02", 0, 10, 0)]);
  assert.equal(p.holdings.length, 0);
  near(p.totalInvested, 0);
  near(p.monthContribution, -1000); // money out, not a market loss
  near(p.monthMarketGain, 0);
});

test("returns are marked as month-end estimates until the engine supplies them", () => {
  assert.equal(buildPortfolio([fund], [entry("2024-01", 100, 10, 1000)]).returnsSource, "month-ends");
});
