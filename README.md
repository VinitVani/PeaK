# peAk

A private, local-first portfolio assistant for Indian investors. Your bank
balances, mutual funds, stocks, bonds and retirement accounts on one screen,
with an AI agent that can investigate questions about them without ever
inventing a number.

Everything runs on your own machine. Portfolio data never leaves it, except
what you choose to send to an AI provider.

## How it is built

```
peAk/
├── app/      Next.js dashboard: daily net worth, market comparison, alerts,
│             what moved your portfolio, plan and tax views
└── engine/   Python analytics engine: CAS statement parsing, XIRR, allocation,
              FIFO tax lots, fund look-through, and 18 tools an AI agent can call
```

The rule that holds the two together: **the engine computes every number; a
language model only explains them.** Every figure an AI answer cites must come
from an engine tool result. See [`engine/DESIGN_RULES.md`](engine/DESIGN_RULES.md)
and the hand-checked calculations in [`engine/VERIFIED.md`](engine/VERIFIED.md).

## Status

Work in progress. Both halves run on their own today; connecting them is under way.

| Part | State |
|---|---|
| Dashboard (`app/`) | Working: manual monthly entry, daily ledger, Nifty comparison, alerts, Telegram digest, plan and tax views |
| Engine (`engine/`) | Working as a CLI: CAS parsing, analytics, agent tools, multi-agent advisor. 323 offline tests |
| Engine as a local service for the app | Planned |
| CAS statement import in the app | Planned |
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

For AI features, copy `engine/.env.example` to `engine/.env` and add a key for
Anthropic (Claude) or Gemini.

## Privacy

- No account, no cloud database, no telemetry.
- Statements, portfolio databases and `.env` files are git-ignored, and a
  pre-commit hook blocks committing credentials or financial statements:
  `git config core.hooksPath .githooks`.
- This is a personal tool, not investment advice, and it never places orders.
