# NewFin

Personal portfolio analytics and AI review for Indian investors. Reads your
Consolidated Account Statements, computes the numbers that matter, and gives an
AI agent the tools to reason about them.

Built for a single user analysing their own money — not a regulated advisory
service. See [Scope and limits](#scope-and-limits).

## Why CAS and not an API

A Groww (or Zerodha, or any broker) API gives you that broker's equity
holdings. The NSDL/CDSL and CAMS/KFintech Consolidated Account Statements give
you **everything under your PAN** — every demat account, every mutual fund
folio, across every platform — plus the full transaction history that XIRR
needs. It costs nothing and needs no regulatory status.

Broker APIs are Phase 2, for live intraday prices and order placement. They
are not needed for analysis.

Bank account data is deliberately out of scope: India's Account Aggregator
framework requires the consuming entity to be RBI/SEBI/IRDAI/PFRDA-regulated,
which a personal project cannot be. Statement parsing is the practical route,
and is not yet implemented.

## Design rule

```
CAS PDFs ──► ingest ──► Portfolio ──► market.refresh ──► analytics
                                                            │
                                                            ▼
                                                   report (facts)
                                                            │
                                                            ▼
                                            advisor / agent tools
```

**The analytics layer computes every number. The LLM only explains them.**
The model is never asked to calculate a return, a drift, or a tax figure — the
system prompt requires every figure it cites to appear verbatim in the report.
Models are excellent at "your small-cap sleeve is 17 percentage points
overweight and here's the tax cost of fixing it" and unreliable at computing
the 17.

That extends to *formatting*. Every rupee amount ships pre-formatted as a
`*_inr` string, and the prompt forbids the model from grouping digits itself.
This is not theoretical: on the first live run a model rendered ₹14,18,514 as
₹1,41,851.432 — plausible-looking, wrong by an order of magnitude. Indian
lakh/crore grouping is a formatting task, so it belongs in Python.

## AI providers

Two backends, selected automatically from whichever API key is present
(Anthropic wins if both are). Override with `NEWFIN_PROVIDER` or `-p`:

| Provider | Default model | Notes |
|---|---|---|
| `claude` | `claude-opus-5` | Deepest analysis. $5/$25 per MTok; ~₹4/run. Server-side refusal fallback enabled. |
| `gemini` | `gemini-3.6-flash` | Has a **free tier**, so routine daily runs cost nothing. Good default for getting started. |

```bash
newfin advise                    # auto-detect
newfin advise -p gemini          # force a provider
newfin advise -q "should I consolidate my index and flexi-cap funds?"
```

Install only what you need: `pip install -e '.[gemini]'` or `'.[claude]'`.

## Setup

```bash
python3 -m venv .venv
./.venv/bin/pip install -r requirements.txt

cp .env.example .env      # then add your Anthropic API key and PAN
```

Try it immediately with synthetic data, no statements or API key needed:

```bash
./.venv/bin/python -m newfin.cli demo
```

Optionally install the `newfin` command:

```bash
./.venv/bin/pip install -e .
newfin demo
```

**VS Code:** select `.venv/bin/python` as the interpreter
(`Cmd+Shift+P` → *Python: Select Interpreter*), or the editor will report
missing imports while the code runs fine.

## Getting your statements

Both are free, emailed, and password-protected with your PAN.

| Statement | Covers | Request from |
|---|---|---|
| **NSDL/CDSL CAS** | All demat holdings: equities, bonds, MFs held in demat, NPS | [NSDL](https://nsdlcas.nsdl.com/) or [CDSL](https://www.cdslindia.com/) — whichever holds your demat |
| **CAMS/KFintech CAS** | All mutual fund folios **with full transaction history** | [CAMS](https://www.camsonline.com/Investors/Statements/Consolidated-Account-Statement) — request the **DETAILED** type, not SUMMARY |

Ask for the longest available period. The CAMS **detailed** statement is what
makes XIRR possible — a summary statement has no transactions.

Drop the PDFs into `data/cas/` (gitignored) and run:

```bash
./.venv/bin/python -m newfin.cli report --refresh --save
```

## Fund look-through (optional)

Six funds can be far less diversified than they look. This answers what you
*actually* own after seeing through them — and it routinely surfaces a stock
that has quietly become a top-5 position without appearing in your holdings
list at all.

To enable it, download the **monthly portfolio disclosure** for each fund you
hold from its AMC's website (SEBI mandates publication; the files are free)
and drop the `.xlsx` or `.csv` into `data/holdings/`. Look-through and overlap
then appear on every report automatically.

Layouts differ per AMC, so the parser detects columns heuristically — it looks
for an instrument-name column plus ISIN or `% to Net Assets`, skips title
blocks, section labels and total rows, and reports any file it cannot read
rather than failing the run.

There is deliberately no auto-fetcher. AMFI's disclosure portal is
JavaScript-rendered with no machine-readable index, and the free aggregator
APIs are unreliable — `mfdata.in` was returning HTTP 522 when this was built.
A manual quarterly download is more dependable than a scraper that breaks
silently.

## Agent tools

18 tools an AI agent can call. Each returns computed facts; the agent chooses
*which* to call and in what order, and never calculates anything itself. That
division is what makes an agent over this system trustworthy rather than merely
fluent.

```bash
newfin tools                      # list them
newfin tools --schema             # JSON schemas, for wiring into an agent
newfin tool stress_test --args '{"window":"covid"}'
```

The ones that don't exist on other platforms:

| Tool | What makes it different |
|---|---|
| `simulate` | Apply proposed trades and get the real tax bill and allocation change back. Lets an agent price a recommendation instead of asserting it. Nothing is mutated, so several options can be tried against one starting point. |
| `benchmark_portfolio` | Replays your **actual** purchase dates into an index fund. Holds timing constant so only fund choice varies — answers "is my 15.67% any good" rather than comparing against a calendar-year index figure. |
| `stress_test` | Applies **real** NAV movements from real historical windows (COVID, 2022 rates, demonetisation, taper tantrum) to the units you hold today. Not a modelled shock. |
| `behaviour_gap` | Isolates the effect of *when* you invested from *what* you bought, by pricing both sides on the same NAV series. A single lumpsum correctly scores exactly zero. |
| `counterfactual` | Replays one holding's real cashflows into a different fund. The honest form of "should I have bought something else". |
| `harvest_plan` | Names the specific lots to sell to use the annual LTCG exemption tax-free. Prescriptive, not a bucket total. |
| `missed_sip_audit` | Finds gaps in monthly SIP schedules — usually a failed mandate, which nothing else surfaces. Reports the rupees never invested. |
| `plan_type_audit` | Detects Regular-plan holdings from the scheme name and sizes the commission drag. |
| `drawdown_experienced` | The worst fall in **your** position value, which differs from the fund's headline drawdown because it accounts for when you were still accumulating. |
| `sector_exposure` | True sector concentration through the funds. Three funds with low pairwise overlap can still be two-thirds financials. |
| `overlap_with_candidate` | Before buying a fund, how much would it duplicate what you own? Prospective, not retrospective. |
| `rolling_returns` | Return distribution across every rolling window in a fund's history, including how often one ended negative. |

Supporting: `get_portfolio`, `search_scheme`, `fund_meta`,
`list_stress_windows`, `stress_test_all`, `drawdown_behaviour`.

Two properties hold throughout: **tools never raise at the agent** (failures
come back as `{"error": ...}` so a loop can adapt), and **every tool reports its
own coverage** — a result that silently analysed 60% of the portfolio would be
worse than one that refused.

## Commands

```
newfin demo                    synthetic data, no setup required
newfin report                  parse data/cas/*.pdf and show the analysis
newfin report --refresh        re-price to the latest close first
newfin report --save           store a snapshot for history
newfin report --json           raw report, for piping elsewhere
newfin advise                  Claude's review of the computed report
newfin advise -q "should I rebalance given the tax cost?"
newfin cost                    estimate the API cost of one advise run
newfin history                 past snapshots
newfin tools                   list the 18 agent tools
newfin tool <name> --args '{}' call one tool directly
newfin synth-cas               generate a synthetic CAS PDF (testing)
newfin synth-holdings          generate synthetic AMC disclosures (testing)
```

Every command takes `--demo` to run against synthetic data.

## What it computes

- **XIRR**, per holding and portfolio-wide, by bisection over the real
  cashflow dates. Reinvested dividends are correctly excluded (no money enters
  or leaves your pocket). Holdings without transaction history are excluded and
  the excluded amount is always reported rather than silently dropped.
- **Allocation drift** against the target policy in `config.py`, with the rupee
  amount to buy or sell, flagged only outside the rebalance band.
- **Concentration** — largest positions as a share of the book.
- **Capital gains buckets** via FIFO lot matching, split long/short term with
  the 12-month equity and 24-month non-equity thresholds, plus lots turning
  long-term within 90 days.
- **Look-through exposure** — true stock-level holdings aggregated across every
  fund plus direct equity, with which funds create each position. Coverage is
  always stated, so partial data reads as a floor rather than an exact total.
- **Fund overlap** — pairwise common-holdings weight (for every stock two funds
  share, the smaller of the two weights, summed). Read it as "this much of each
  fund is in the same stocks". Bounded by the fund's disclosed equity weight,
  not by 100.

Configure your target allocation, rebalance band, overlap flag threshold, and
tax constants in [`newfin/config.py`](newfin/config.py).

## Costs

| Item | Cost |
|---|---|
| CAS parsing, NAVs, equity prices, AMC disclosures | Free |
| Gemini free tier | Free, subject to daily request limits |
| Claude (Opus 5) | ~₹4 per `advise` run |
| Hosting | Free — runs locally |

On Gemini's free tier the whole thing runs at zero marginal cost. On Claude, the
stable system prompt is cached so repeated runs only pay for the changing
report, and `NEWFIN_CLAUDE_MODEL=claude-sonnet-5` roughly halves it.

`newfin cost` estimates a run before you make it. It deliberately reports no
rupee figure for models with no published rate on file, rather than guessing.

## Tests

```bash
./.venv/bin/python -m pytest -q
```

The suite concentrates on the money-critical maths — XIRR against known
closed-form cases, FIFO lot consumption, long/short-term classification, and
the cost-basis regression described below. If those are wrong, every downstream
number and every word of AI commentary is wrong with them.

`ingest.py` is covered by round-trip tests: each run generates a CAMS DETAILED
CAS PDF from a known portfolio, parses it back through the real `casparser`
path, and asserts the XIRR and cost basis come out identical. Real statements
can't be committed as fixtures, and the failure mode being guarded against is
silent — a dropped transaction raises nothing, it just corrupts the numbers.
That bug was real: without repeating the table header on each page, 64 SIP
instalments parsed as 39.

## Scope and limits

**Not implemented yet:** bank statement ingestion, broker API integration,
web UI.

**Known limitations:**

- Bonds and NPS have no free live price feed; their CAS valuation is retained
  as-is on refresh.
- Look-through covers only funds with a disclosure file present, and only their
  listed-equity rows (debt and derivative positions are ignored). Reported
  exposures are floors. Fund matching is by name-token similarity, so an
  unusually named scheme may not match its file — check the coverage line.
- AMC disclosures are month-end, so look-through lags live prices by up to a
  month. Fine for concentration and overlap; not a live position feed.
- Non-equity capital gains are taxed at slab rate, which the tool cannot know.
  It reports the gain and excludes it from the tax estimate.
- Tax constants encode India FY 2025-26 rules as understood at the time of
  writing. **Verify against the current Finance Act before acting.**
- The **Gemini** path is verified end to end against the live API. The
  **Claude** path is verified only structurally — the request shape is checked
  against anthropic SDK 0.120.0, but it has not been run with a real key, so
  its first real run is still a first run.
- Per-fund tax on exit isn't computed; only portfolio-level buckets are. The
  advisor correctly says so rather than estimating it.

**Cost basis:** demat statements report holdings with no purchase history.
Those positions return `None` for cost basis rather than zero — treating them
as zero-cost reported the entire position value as profit and inflated
portfolio return badly. P&L and absolute return therefore cover only the
subset of the book with a known basis, and the excluded value is always shown.

**Regulatory:** this analyses your own portfolio. Giving personalised
investment advice to anyone else for consideration requires SEBI Investment
Adviser registration. If you later add order placement through a broker API,
SEBI's algo trading framework applies — static IP registered with the broker,
exchange-assigned Algo-ID, daily 2FA, and a 10 orders/second cap.
