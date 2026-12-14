# Engine design rules

The engine is the analytical core of peAk: Groww import, XIRR, allocation, tax,
look-through and the analysis tools. These rules keep its numbers trustworthy.

## Prime directive

**Compute, don't generate.** Every financial figure originates in tested Python.
A language model may choose which tools to call and explain the results; it
never calculates a return, a drift or a tax figure, and every figure it cites
must appear in a tool result.

## Rules

Breaking any of these is a defect, not a trade-off.

1. **The engine never imports from the app,** reads environment config beyond
   `newfin.config`, or touches a database other than its price cache. The app
   wraps the engine; it does not reach into it. Enforced by a test.
2. **Unknown is not zero.** A demat holding with no purchase history has
   `cost_basis = None`. Never write `0` to mean "we don't know".
3. **Every rupee value ships a preformatted `*_inr` string** with Indian
   lakh/crore grouping. The app and the model never format currency.
4. **Local-first.** Portfolio data stays on the user's machine. The only thing
   that leaves it is what is sent to an LLM provider the user has chosen.
5. **PAN never appears** in logs, reports, tool results or any response.
6. **No execution. No order placement. Ever.** A product principle, not a scope
   decision.
7. **No language model in any detection or gating path.** Python decides what to
   surface; the model only phrases what already cleared.
8. **History is recalculated, never edited.** Every past month comes from the
   reports and prices each time. Nothing is typed over a computed figure.
9. **Coverage is part of the answer.** Any partial analysis states what it
   excludes. Partial results presented as complete are worse than a refusal.
10. **Never a projection without its distribution.** No assumed return rate
    anywhere.

## Conventions

| Thing | Rule |
|---|---|
| Transaction amounts | Always positive magnitude. Direction lives in `kind`; two sources of truth invite a sign error in XIRR |
| JSON with ₹ | `json.dumps(..., ensure_ascii=False)`, or the rupee sign leaks as `₹` |
| Rich console output | `escape()` anything containing `[...]` or it is parsed as a style tag |
| Diagnostics | stderr. stdout is reserved for `--json` payloads |

## Testing

- `python -m pytest -q` runs fully offline: no network, no database.
- **Never mock the analytical core.** Tests assert on real computed numbers.
- A refactor that changes a number is a defect even when the code reads better.

## Bugs that already happened

Do not reintroduce these. Each one shipped a plausible, wrong number.

| Bug | Effect |
|---|---|
| Cost basis treated as `0` when unknown | Reported 65.13% return against a true 46.24%: **19 percentage points** |
| Model formatted currency itself | ₹14,18,514 rendered as ₹1,41,851.432 |
| Substring fund matching | "X Fund" matched "UTI Nifty 50 Inde**x Fund**", which would apply a trade to the wrong holding. Match on tokens; refuse when ambiguous |
| Loop variable shadowed the stderr console | Diagnostics silently lost |
| Status message written to stdout | Corrupted `--json` output |
| Tax reported as ₹0 on demat holdings | Read as tax-free rather than unknown |
| Fund cost basis as purchases minus sale proceeds | After selling half of a fund that had doubled, the rest showed as costing ₹0 |
| Price history cached for the life of the service | After ten days the current month had no price and the sync failed |
| Name keywords used as the asset class | Sector funds landed in "other"; SDL index funds in equity |
