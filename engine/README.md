# peAk engine

The part of peAk that works out the numbers. It reads your Groww reports, prices
every holding, and serves the results to the dashboard over a local HTTP service
that only answers this machine.

It needs no account, key or password.

## What it does

- **Groww mutual funds** (`newfin/groww.py`): reads the Mutual Funds order
  history. Groww lists funds by name only, so each one is matched to its AMFI
  scheme code by checking the NAVs on your own transactions against the
  scheme's official NAV history. A name alone never decides a match.
- **Groww stocks** (`newfin/groww_stocks.py`): reads the Stocks order history
  and the holdings statement together. Splits and bonus issues are applied from
  their ex-dates, a demerger moves cost from the parent to the new shares, and
  every quantity must reconcile with the holdings statement or the import is
  refused and the stock named.
- **Returns, allocation and tax** (`newfin/analytics.py`): XIRR from every
  transaction date, allocation against a target, and long/short-term gains from
  first-in-first-out lots.
- **Asset classes** (`newfin/classify.py`): from the fund name first, then
  replaced by AMFI's own category once a fund is matched.
- **Look-through** (`newfin/lookthrough.py`): what you own through your funds,
  when AMC portfolio files are placed in `data/holdings/`.
- **Analysis tools** (`newfin/toolkit.py`): 18 functions (stress tests against
  real market falls, "what if I had bought the index", tax-harvest plans and
  more) that return computed facts. The dashboard does not call them yet.

## Run it

```bash
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt -e .
./.venv/bin/python -m peak_service      # http://127.0.0.1:8765
./.venv/bin/python -m pytest -q         # offline, a few seconds
```

The engine reads three Groww reports (Mutual Funds order history, Stocks order
history, Stocks holdings statement, downloaded as Excel from Groww's Reports
page). Upload them on the dashboard's Holdings page; they are kept in
`data/groww/`, and a report that is replaced moves to `data/groww/previous/`.
Without any, the engine serves a synthetic demo portfolio.

Loading takes about half a minute while prices download. `/health` answers
straight away with a "loading" message during that time.

## Endpoints

| Endpoint | Returns |
|---|---|
| `GET /health` | Which source is loaded and how many holdings |
| `GET /report` | Totals, allocation, per-holding figures and tax |
| `GET /returns` | XIRR for every holding and for the portfolio |
| `GET /groww/monthly` | Units, cost, price and value at every month end, for the dashboard's sync |
| `GET /tools`, `POST /tools/{name}` | The analysis tools |
| `POST /groww/reports` | Takes new reports, checks them and switches to them, all or nothing |
| `POST /reload` | Re-read the reports |

## Rules

[`DESIGN_RULES.md`](DESIGN_RULES.md) lists the rules that keep the numbers
trustworthy, and the bugs that led to them. [`VERIFIED.md`](VERIFIED.md) records
each calculation that has been checked by hand.

## Limits

- Groww's fund report rounds units and NAV to two decimals, so units can differ
  slightly from the Groww app.
- A report covers only the dates chosen when it was downloaded. Purchases before
  that are missing, and stocks bought earlier will not reconcile.
- Securities with no market price, such as privately placed bonds, are left out
  and named in a warning.
- Tax figures use FY 2025-26 rules and cover listed equity. Debt is taxed at
  your slab rate, which the engine cannot know. Verify before acting.
- After a demerger, the new shares' holding period starts on their listing day
  here. Tax law counts it from the parent's purchase date.

The earlier command-line tool, the AI agent stack, the policy and journal
features and CAS statement import are on the `archive/before-streamline` branch.
