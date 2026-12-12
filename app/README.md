# PeaK — personal portfolio dashboard

A local, single-user dashboard that puts your bank balances, mutual funds, stocks, bonds
and retirement accounts (PPF / EPF / NPS) on one screen and tells you what is actually
happening across all of them. Everything is entered by hand, once a month. Data never
leaves your machine — it lives in a SQLite file under `data/`.

## Run it

```bash
npm install
npm run dev          # http://localhost:3000
```

Want to see it populated before entering your own numbers?

```bash
npm run seed:demo            # seeds data/peak.db (the first profile) if it is empty
npm run seed:demo -- --reset # wipe that profile and re-seed
# or tick "Demo profile" when creating a profile in the app (Profiles → New profile)
```

To keep the demo *and* track real money, create a second profile for yourself.

## Security

- **Owner account.** The first visit asks you to create a username and password (min 8
  characters). Everything in the app — pages, server actions, and the `/api/*` routes —
  requires a signed-in session (a signed, HTTP-only cookie valid for 30 days). **Sign out**
  signs out every browser; **Profiles → Account** changes the password (which also signs
  out everywhere else).
- **Profile PINs.** Every non-demo profile must have a 4–6 digit PIN. Opening such a
  profile shows a lock screen; the first time, it asks you to create the PIN. An unlock
  lasts 8 hours or until you press **Lock** / sign out. Demo profiles never ask for a PIN.
  Change a PIN from **Profiles** (needs the current PIN).
- **Storage.** Password and PINs are scrypt-hashed in `data/auth.json` /
  `data/profiles.json` (file mode 600, written atomically with a `.bak` of the previous
  version) next to a random server secret used to sign cookies. PIN hashes never leave the
  server. Nothing is sent anywhere.
- **Brute force.** Repeated wrong passwords or PINs back off exponentially. Browsers that
  have signed in before get their own attempt budget, so someone guessing from another
  device can't lock you out of your usual browser.
- **Recovery.** If `auth.json` or `profiles.json` is damaged, PeaK restores it from its
  `.bak`; if both are unreadable it refuses to start rather than guessing. Forgot the
  password? Click **Forgot password?** on the sign-in page: PeaK writes a one-time code
  (with your username) to `data/password-reset.txt` and the server terminal, valid 15
  minutes. Entering it sets a new password and signs out every other browser. Forgot a
  PIN? Remove `pinHash`/`pinSalt` for that profile in `data/profiles.json`; you'll be
  asked to set a new one.
- This is a lock for a personal machine / home network, not hardened for the public
  internet — don't expose it without HTTPS and a reverse proxy.

## Every day: the Today page

The home screen is a daily briefing, not a monthly report:

- **Net worth, today's move, this week, this month** — from a *daily ledger* of values
  PeaK writes every day (live price × your units; holdings without a live price are
  carried at their monthly value). On first visit it **backfills ~90 days** from
  mfapi/Yahoo price history so the chart is full from day one. Every move is **market
  movement only**: SIPs, monthly updates, bank-balance changes and added or removed
  holdings are reported separately as *new money*, never as gains or losses.
- **You vs. Nifty 50** — a daily performance index (unaffected by new money) against the
  index, rebased to 100, with 1W/1M/3M. The Nifty history keeps updating with each capture.
- **Needs attention** — holdings ranked strictly by **rupees changed**, biggest first
  (gains and losses alike), then overdue monthly update, stale prices and SIPs due this
  week. Holding checks: latest one-day move (funds by NAV date), drop
  from the 90-day high, loss vs cost. A holding only appears when the amount is at least
  0.2% of net worth (min ₹1,000) — a 2% dip in a ₹5L fund outranks a 50% drop in a ₹2,000
  stock. One alert per holding; its other signals are folded in.
- **Market pulse** — Nifty 50, Sensex, Nifty Midcap 100, gold ₹/g, USD/INR.
- **Click any top tile** (Net worth, Latest move, This week, This month) to see what every
  holding contributed to that number — stocks, funds, ETFs, gold, and the bank/FDs that
  didn't move — ranked, split by asset class, new money excluded, with a table view.
  Net worth shows gain since purchase; Latest move shows each holding's last one-day move
  (funds by NAV date).
- **Up next** (SIP calendar from the SIP amount/day on each holding) and a
  **check-in streak**.

**Daily job.** While the app is running, at the time set in Settings (default 18:30 IST)
it refreshes prices, records the day's values, and — if you connect a Telegram bot —
sends a two-line digest to your phone. The scheduler starts with the server
(`src/instrumentation.ts`), so restart `npm run dev` / `npm start` after upgrading.
Keep the app running with `npm run build && npm start` under `launchd` for a truly
hands-off daily record; opening the Today page also captures the day if the job hasn't.

**Telegram in two minutes.** Create a bot with **@BotFather** (copy the token), send
your bot any message, get your chat id from **@userinfobot**, paste both in Settings →
*Daily digest*, then *Send test digest*.

**Phone.** Add the app to your home screen (it ships a web-app manifest); it works on
your LAN via the Network URL that `npm run dev` prints.

## Profiles

PeaK keeps any number of **profiles** — completely separate portfolios, each in its own
SQLite file under `data/`. Use the switcher at the top of the sidebar to change profile,
or **Profiles → New profile** to add one (optionally pre-filled with demo data). The
database that existed before profiles were introduced becomes the first profile
(named *Demo portfolio* if it had data). Deleting a profile deletes its file.

## Monthly routine (about 5 minutes)

1. **Holdings** — add each account / fund / stock / scheme once. Pick a *type* (bank, MF,
   stock…) and an *asset class* (equity, debt, cash, hybrid, gold) — the class drives
   allocation. Archive a holding when you exit it; its history stays.
2. **Monthly updates → Open month** — the form is prefilled with last month's values.
   For each holding enter:
   - **Invested (total)** — the cumulative amount you have put in so far (cost basis),
     *not* this month's SIP. Bank accounts skip this.
   - **Current value** — what it is worth today. For MFs / stocks / SGBs you can type
     units and NAV/price instead and the value is computed.
   - Leave *value* blank to skip a holding that month.
3. **Overview** — read the insights. (Saving a month takes you to **Today**.)

## Live prices

Holdings can be linked to a free public price source; the dashboard then shows a
**live** net worth on top of your last monthly snapshot (live price × the units you
recorded), and the monthly form gets a **Fetch latest prices** button that fills in the
NAV / price column for you.

| Holding type | Source | What you link |
|---|---|---|
| Mutual fund | AMFI NAV via [mfapi.in](https://www.mfapi.in) | Search the scheme name; pick the exact plan (Direct/Regular, Growth/IDCW) |
| Stock, bond, ETF | Yahoo Finance | Search the company; only NSE (`.NS`) and BSE (`.BO`) listings are accepted, so every price is in rupees |
| Gold / SGB | Gold spot ₹/gram (COMEX gold × USD/INR) or any Yahoo symbol (e.g. `GOLDBEES.NS`) | Units = grams for spot |

Set the link on the holding's edit page under **Live price**. Prices are cached in the
database, refreshed automatically when a page opens and the last attempt is older than
4 hours, or on demand with **Refresh prices**. A failed refresh keeps the last good price,
is flagged as such, and shows the error; "prices <time>" always means the last *successful*
refresh. Bonds and "Other" holdings linked to a price get units and price fields too.

Caveats: both sources are unofficial and free — Yahoo occasionally rate-limits (the app
retries); MF NAVs are end-of-day; gold spot excludes Indian import duty and GST, so it
runs a few percent below IBJA/retail. Bank, FD, PPF, EPF and NPS have no live source.

## What the dashboard tells you

- **Net worth**, this month's change, lifetime gain and **portfolio XIRR**.
- **Insights** — plain-language observations: how much of this month's change was new
  money vs. market movement, concentration in a single holding, drift from your target
  allocation, months of expenses your cash covers, best/worst movers, holdings below cost.
- **Net worth over time**, stacked by asset class, against the amount invested.
- **Where each month's change came from** — contributions vs. market gain/loss.
- **Allocation** vs. targets you set in Settings.
- **Holdings table** — invested, value, gain, XIRR, 1-month change and weight for each.

Every chart has a **Table** toggle with the exact numbers.

### How the numbers are defined

- *Gain* = value − invested (lifetime, based on the cost basis you enter).
- *Market gain* for a month is measured on price wherever PeaK can trust it: for a holding
  whose units × price still reconciles with its recorded value in both months, market gain
  is units held × the price move, and everything else — units bought, sold or corrected —
  is *contribution*. Where there is no usable price (a bank balance, an unpriced fund, or a
  value you typed by hand), contribution is Δ invested and market gain is Δ value − Δ invested.
- *Contribution* treats a holding's first month as new money (its full value) and a month
  it disappears as money out, so selling into cash or starting to track an old investment
  never shows up as market gain or loss.
- The per-holding **1 mo** column follows the same rule — market movement only — so a SIP
  or a withdrawal never appears as performance.
- A value of **0** means the position is closed. PeaK books it as money out at the last
  recorded value — exactly what clearing the row does — so selling never shows up as a
  market loss. (A holding that became worthless is therefore also recorded as money out:
  net worth falls, but your return is left unchanged.)
- **Archiving** a holding keeps every month you already recorded, but stops it counting
  towards what you hold now — the same rule the daily ledger uses, so Today, the chart and
  the digest can't disagree. Its exit is booked as money out, not a loss.
- *XIRR* is the money-weighted return **since you started tracking**: the first snapshot's
  market value is the opening purchase, later Δ invested amounts are dated cash flows, a
  holding that disappears returns its last value, and the latest value closes the position.
  It needs two months; until there is a year of history PeaK shows the plain return on the
  money you've put in, because annualising (or de-annualising) a part-year window flatters
  SIPs, top-ups and re-entries.

## Look-through: what you actually own

**Look-through** splits every fund into what it holds and adds it all up, so you see
"ICICI Bank: ₹1L, 2% of everything" rather than "HDFC Flexi Cap: 10%". One line per
company, however many funds (and your direct shares) hold it; a company's bonds are shown
separately from its shares. Click a line to see which holdings it comes through; open a
fund under *Inside each fund* for its complete list with % of the fund and your rupees.

- Portfolios come from Groww's fund pages and are **month-end** (funds disclose monthly);
  values are today's. They refresh weekly with the daily job, or via *Refresh fund portfolios*.
- Funds are matched by **AMFI scheme code**, shares by **NSE/BSE ticker** — link them on the
  Holdings page. A fund held inside a fund is split one level down.
- Anything that can't be split exactly — bank, FD, PPF, EPF, NPS, gold, ETFs (their
  portfolios aren't published), or a fund PeaK can't match — stays as one line. You can link
  an unmatched fund by pasting its groww.in page.

## Monthly review (local AI)

**Review** asks a model running *on your Mac* — through [Ollama](https://ollama.com) — to
write a short monthly review: where you stand against your targets, what changed, two to
four concrete actions with amounts, and what to watch. Nothing is sent to the internet.

How it stays honest:

- **PeaK does the arithmetic, the model does the words.** The model is handed a fixed
  *facts pack* (mix vs targets with rupee gaps, cash runway against a 6-month buffer, a
  deployment plan split into tranches, SIPs, winners and losers vs cost, dust positions
  under 1%, duplicated exposures, data gaps) and is told to copy figures from it verbatim.
- **Judgement lives in the code, not the model.** A *materiality floor* — ₹10,000 or 1% of
  net worth, whichever is larger — keeps trivial moves out of the actions; the deployment
  plan is ordered biggest first; and what deserves watching is ranked by PeaK (real losses,
  then duplicated exposure, then missing data, then dust) rather than left to the model.
- **Every figure is checked.** Any rupee amount or percentage in the review that isn't in
  the facts pack is highlighted as *unverified* — the model's own arithmetic, not PeaK's.
- **Every review is auditable.** "What this review was based on" shows the exact facts the
  model saw. Reviews are kept per month, so you can look back at what you decided.
- **It never predicts and never tips.** The prompt forbids price or return predictions and
  naming any stock or fund that isn't already in your portfolio.

Setup: install Ollama, run `ollama pull qwen2.5:7b` (≈4.7 GB; any chat model works, a
7–8B model suits a 16 GB Mac), then pick the model under **Settings → Monthly review**.
Writing a review takes 20–90 seconds on Apple Silicon. Leave the model blank to turn the
feature off.

## Stack

Next.js 16 (App Router, Server Functions) · TypeScript · Tailwind 4 · SQLite via
`better-sqlite3` + Drizzle · Recharts. A local owner account only — no cloud services. The
only outbound calls are price lookups (mfapi.in, Yahoo Finance) and, if you set it up,
Telegram.

Set `PEAK_DATA_DIR` to move the data folder (profiles + registry), e.g. into iCloud Drive for backup.
