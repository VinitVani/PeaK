# peAk

A private, local-first portfolio assistant for Indian investors. Your Groww
mutual funds and stocks on one screen, with no manual data entry: every
holding, cost and month of history is calculated from Groww's own reports and
market prices.

Everything runs on your own machine. Portfolio data never leaves it, except
what you choose to send to an AI provider.

## How it is built

```
peAk/
├── app/      Next.js dashboard in five pages: Today, Portfolio, Plan,
│             History and Review
└── engine/   Python analytics engine: CAS statement parsing, XIRR, allocation,
              FIFO tax lots, fund look-through, and 18 tools an AI agent can call,
              served to the dashboard by a local HTTP service (127.0.0.1 only)
```

The rule that holds the two together: **the engine computes every number; a
language model only explains them.** Every figure an AI answer cites must come
from an engine tool result. See [`engine/DESIGN_RULES.md`](engine/DESIGN_RULES.md)
and the hand-checked calculations in [`engine/VERIFIED.md`](engine/VERIFIED.md).

## Status

Work in progress. The engine now runs as a local service and the dashboard talks to it; the features built on that link are next.

| Part | State |
|---|---|
| Dashboard (`app/`) | Working, in five pages. **Today:** net worth, what moved, what needs attention. **Portfolio:** every holding, allocation, look-through, Groww sync. **Plan:** rebalancing, goal, tax. **History:** charts and monthly updates. **Review:** local AI monthly review |
| Engine (`engine/`) | Working: Groww and CAS import, analytics, agent tools, multi-agent advisor, as a CLI and as a local service. 372 offline tests |
| Dashboard ↔ engine link | Working: Groww-synced funds use the engine's transaction-based XIRR on every page; Settings shows the engine's status |
| Groww import | Working: mutual funds from the order history (each fund matched to its AMFI code by NAV history) and stocks from the order history plus holdings statement (splits, bonuses and demergers handled, every quantity reconciled). Syncs into the dashboard from Portfolio, with a preview first |
| "Ask" panel: AI agent with a live trace and cited figures | Planned |

## Run it

**Dashboard**

```bash
cd app
npm install
npm run seed:demo   # optional: demo data
npm run dev         # http://localhost:3000
```

**Engine**

```bash
cd engine
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt -e .
./.venv/bin/newfin demo           # synthetic portfolio, no setup needed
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
Analytics engine shows which one it is reading. Endpoints: `GET /health`, `GET /report`, `GET /tools`,
`POST /tools/{name}`, `POST /reload`.

For AI features, copy `engine/.env.example` to `engine/.env` and add a key for
Anthropic (Claude) or Gemini.

## Privacy

- No account, no cloud database, no telemetry.
- Statements, portfolio databases and `.env` files are git-ignored, and a
  pre-commit hook blocks committing credentials or financial statements:
  `git config core.hooksPath .githooks`.
- This is a personal tool, not investment advice, and it never places orders.
