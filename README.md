# peAk

A private, local-first portfolio assistant for Indian investors. Your Groww
mutual funds and stocks on one screen, with no manual data entry: every
holding, cost and month of history is calculated from Groww's own reports and
market prices.

Everything runs on your own machine. Portfolio data never leaves it. The only
outbound calls are price and fund lookups by code or name.

## How it is built

```
peAk/
├── app/      Next.js dashboard in five pages: Today, Portfolio, Plan,
│             History and Review
└── engine/   Python analytics engine: Groww import, XIRR, allocation, FIFO tax
              lots, fund look-through and 18 analysis tools, served to the
              dashboard by a local HTTP service (127.0.0.1 only)
```

The rule the project is built towards: **the engine computes every number; the
dashboard and any language model only show and explain them.** Today the engine
supplies the holdings, the monthly history and every return figure. The
dashboard still works out allocation, the daily ledger, its tax estimate and
look-through itself; moving those to the engine is the next step. See [`engine/DESIGN_RULES.md`](engine/DESIGN_RULES.md)
and the hand-checked calculations in [`engine/VERIFIED.md`](engine/VERIFIED.md).

## Status

Work in progress.

| Part | State |
|---|---|
| Dashboard (`app/`) | Working, in five pages: Today, Portfolio, Plan, History and Review |
| Engine (`engine/`) | Working: Groww funds and stocks, returns, tax, look-through and analysis tools, as a local service. 265 offline tests |
| Groww sync | Working: funds matched to AMFI codes by NAV history; stock splits, bonuses and demergers handled and every quantity reconciled; synced from Portfolio with a preview first |
| Returns | Every holding and the total use the engine's transaction-dated XIRR |
| Tax, allocation and look-through from the engine | Planned: the dashboard still uses its own versions |
| "Ask" panel over the engine's analysis tools | Planned |

## Run it

**Dashboard**

```bash
cd app
npm install
npm run seed:demo   # optional: demo data
npm run dev         # http://localhost:3000
npm test            # the dashboard's tests
```

**Engine**

```bash
cd engine
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt -e .
./.venv/bin/python -m pytest -q   # offline test suite
```

**Both together:** start the engine service, then the dashboard.

```bash
cd app
npm run engine      # terminal 1: engine on http://127.0.0.1:8765
npm run dev         # terminal 2: dashboard on http://localhost:3000
```

**Your data:** from Groww's Reports page, download as Excel the Mutual Funds
order history, the Stocks order history and the Stocks holdings statement, and
put them in `engine/data/groww/`. The engine picks them up automatically;
without them, it uses a synthetic demo portfolio. After buying or selling,
download fresh reports and press Sync from Groww on Portfolio. Settings →
Analytics engine shows which one it is reading. Endpoints are listed in
[`engine/README.md`](engine/README.md).

The engine needs no keys or passwords. The monthly review uses a local model
through Ollama, set up in the dashboard's Settings.

The earlier command-line tool, its AI agent stack and CAS statement import are
kept on the `archive/before-streamline` branch.

## Privacy

- No account, no cloud database, no telemetry.
- Statements, portfolio databases and `.env` files are git-ignored, and a
  pre-commit hook blocks committing credentials or financial statements:
  `git config core.hooksPath .githooks`.
- This is a personal tool, not investment advice, and it never places orders.
