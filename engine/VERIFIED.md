# Verification ledger

Every calculation in this product gets hand-checked **once** — against its
output, not its code — and recorded here.

Financial software accumulates calculations faster than anyone can remember
which ones were actually verified. This turns *"have we checked that?"* into a
lookup instead of a guess, and it is the artefact to reach for if a number is
ever disputed.

**Format:** date · what · code result · manual result · verdict.
A recomputation after a change to the calculation gets a new row, never an edit.

---

### 2026-07-29 · Allocation percentage, breach magnitude, rupees-to-fix

Slice 0.6, `newfin/policy_check.py`. Fixture: equity ₹32,10,000 · debt
₹4,41,595 · gold ₹1,83,400 · international ₹1,43,500 · total ₹39,78,495.

| Quantity | Code | Manual | ✓ |
|---|---|---|---|
| equity % of book | 80.6838% | 3,210,000 / 3,978,495 = 80.6838% | ✓ |
| debt % of book | 11.0995% | 441,595 / 3,978,495 = 11.0995% | ✓ |
| equity breach (target 65, band ±5) | 10.6838pp | 80.6838 − 70 = 10.6838 | ✓ |
| debt breach (target 25, band ±5) | −8.9005pp | 11.0995 − 20 = −8.9005 | ✓ |
| `rupees_to_fix` for debt | ₹7,37,371.67 | (0.25 × 3,978,495 − 441,595) / 0.75 | ✓ |
| largest holding % | 50.2703% | 2,000,000 / 3,978,495 = 50.2703% | ✓ |

**Round-trip check on `rupees_to_fix`** — the number must actually land the
sleeve on target, not merely inside its band:

```
(441,595 + 737,371.67) / (3,978,495 + 737,371.67) = 25.000000%   ✓
```

**Two things this caught.** Breach is measured from the *band edge*, not the
target — measuring from the target would put every real portfolio permanently
in breach, and a report that always says "breach" says nothing. And the
worked example in `docs/11-policy-decisions.md` has sleeve percentages summing
to 98.95%, so it carries an unstated remainder; the test fixture is internally
consistent instead of copying those figures.

---

### 2026-08-03 · Database round-trip parity, and where precision is lost

Slice 1.2, `api/services/persistence.py`. The claim under test: a report
computed from Postgres is byte-identical to one computed from the same
portfolio in memory.

**Verified on the real demo portfolio** — 9 holdings, 149 transactions.
Every computed field matches exactly: totals, per-holding XIRR, allocation,
tax positions, and the preformatted `_inr` strings. The only differing keys are
`warnings` and `sources`, which are parse provenance living on `statements`,
not portfolio state.

**Where precision genuinely goes.** `NUMERIC(18,4)` cannot hold a NAV of
987.654321. The loss is then multiplied by the unit count, because
`gain = units × (nav − cost_per_unit)`:

| Term | Truncation | × multiplier | Effect on gain |
|---|---|---|---|
| **NAV** at 4 dp | 0.000021 | × 1,234.57 units | **0.025926** |
| Units at 6 dp | 0.00000012 | × 987.65 nav | 0.000119 |

```
gain in memory   219326.320248
gain from db     219326.294300
delta              0.025947   ->  rounds to 0.03 at 2 dp
```

**NAV dominates units by roughly 200×**, which was the opposite of my first
guess — worth recording, because the instinct is to reach for the unit scale.

**Why the schema is nonetheless right.** AMFI publishes NAVs to exactly four
decimal places, so `NUMERIC(18,4)` is lossless for real data. The failing case
was a fixture with an invented 6-decimal NAV. `test_a_nav_finer_than_four_
decimals_shifts_the_tax_figure` now asserts this boundary deliberately, so if a
price source that quotes finer is ever added, it fails first.

**A real defect this found.** Hydration sorted holdings by `created_at`, which
is `func.now()` — *transaction* time, identical for every row written together.
The sort was a silent no-op and holding order fell to the query planner, making
the parity test genuinely flaky. Fixed with an explicit `seq`.

