# Verification ledger

Every calculation gets hand-checked **once**, against its output and not its
code, and recorded here. It turns "have we checked that?" into a lookup, and it
is what to reach for if a number is ever disputed.

**Format:** date · what · code result · manual result · verdict.
A recomputation after a change to the calculation gets a new row, never an edit.

Entries written for the earlier command-line product (policy checks, a database
round-trip) covered code that is no longer here. They are kept with that code on
the `archive/before-streamline` branch.

**Not yet verified against the Groww app:** per-holding XIRR, month-end values
and the tax buckets on a real portfolio. Check each against Groww's own screens
and add a row.

---

### 2026-12-14 · Fund cost basis after a sale (first-in-first-out)

`newfin/models.py` `fifo_cost`, used by `Holding.cost_basis` and
`groww.monthly_positions`. Fixture: buy 10 units for ₹1,000, buy 10 units for
₹2,000, sell 10 units for ₹3,000.

| Quantity | Code | Manual | ✓ |
|---|---|---|---|
| Units left | 10 | 20 − 10 = 10 | ✓ |
| Cost of what is left | ₹2,000 | the sale uses up the first lot, leaving the ₹2,000 lot | ✓ |
| Cost at the end of the month before the sale | ₹3,000 | 1,000 + 2,000 | ✓ |
| Cost after selling everything at a loss (buy ₹10,000, sell ₹9,000) | ₹0 | nothing is held | ✓ |

**What this caught.** The previous rule was purchases minus sale proceeds:
3,000 − 3,000 = ₹0 for a holding that cost ₹2,000, and ₹1,000 of "cost" left
behind by a fund sold at a loss.

---

### 2026-12-14 · Demerger cost moves between two holdings and nets to zero

`newfin/groww_stocks.py`. Fixture: a parent bought through orders and a child
that arrived without an order, with ₹15,000 of the parent's cost carved out.

| Quantity | Code | Manual | ✓ |
|---|---|---|---|
| Cash flow into the child on the listing day | −₹15,000 | the cost Groww shows for it | ✓ |
| Cash flow out of the parent the same day | +₹15,000 | the same amount, opposite sign | ✓ |
| Net effect on the portfolio | ₹0 | −15,000 + 15,000 | ✓ |
| Parent's share count | unchanged | no shares left the parent | ✓ |
