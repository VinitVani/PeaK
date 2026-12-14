# peAk dashboard

The screen side of peAk: your Groww mutual funds and stocks in one place, with what
changed, what needs attention and how you are doing. Nothing is typed in. Every holding,
cost and month comes from your Groww reports through the [engine](../engine/README.md),
and is stored in a SQLite file under `data/` on this machine.

(Older text and code comments spell the name "PeaK". It is the same app.)

## Run it

```bash
npm install
npm run engine       # terminal 1: the engine, http://127.0.0.1:8765
npm run dev          # terminal 2: the dashboard, http://localhost:3000
npm test             # the dashboard's tests
```

The engine takes about half a minute to load after it starts. Until then Holdings says
the sync is waiting for it.

To look around before using your own data, tick "Demo profile" when creating a profile
(Profiles → New profile), or run `npm run seed:demo`.

## Keeping it up to date

1. On Groww's Reports page, download as Excel: the Mutual Funds order history, the Stocks
   order history and the Stocks holdings statement. Choose a start date before your first
   investment, and keep the file names Groww gives them.
2. On **Holdings**, under **Sync from Groww**, choose the files and press **Upload and
   preview**. This can take a minute while prices are fetched.
3. Read the preview, then **Apply sync**.

The upload is checked before it replaces anything: each file must be the report its name
says, and the stock orders must add up to the holdings statement. If a check fails you are
told why and nothing changes. No restart is needed.

The sync makes the profile an exact copy of the reports: it adds what is new, archives
what you have sold, removes anything that does not come from Groww, and rewrites every
month. Running it twice changes nothing. Do it after you buy or sell, and near month end.

Between syncs, prices refresh every day, so values stay current. Units do not: a purchase
shows up after the next sync.

## The four pages

- **Home**: net worth, what moved today, this week and this month, how it has moved
  since you started, and what needs attention.
- **Holdings**: every holding in one table, allocation against your targets, and the
  Groww sync. **Look-through** and each holding's own page open from here.
- **Plan**: rebalancing towards your targets, and an estimate of tax on unrealised gains.
- **Review**: a monthly review written by a local AI model from figures the app computed.

### Where the numbers come from

- **Returns (XIRR)** come from the engine, which uses the date of every transaction. If
  the engine is off, or the profile still has holdings that are not from Groww, the app
  falls back to an estimate from month-end values and says so beside the figure.
- **Net worth and allocation** use today's prices where there are any, otherwise the
  latest month's values. Every page uses the same calculation.
- **Market movement and new money** are always kept apart. A SIP is new money, not a gain.
- **Tax on the Plan page** is an estimate built from month-end unit changes, for listed
  equity only. The engine holds a more exact version that is not shown yet.
- Below one year of history, returns are shown as the plain return on what you put in.
  An annualised figure over a few months exaggerates.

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

## Every day: the Home page

The home screen is a daily briefing, not a monthly report:

- **Net worth, today's move, this week, this month** — from a *daily ledger* of values
  PeaK writes every day (live price × your units; holdings without a live price are
  carried at their monthly value). On first visit it **backfills ~90 days** from
  mfapi/Yahoo price history so the chart is full from day one. Every move is **market
  movement only**: SIPs, top-ups, sales and added or removed
  holdings are reported separately as *new money*, never as gains or losses.
- **You vs. Nifty 50** — a daily performance index (unaffected by new money) against the
  index, rebased to 100, with 1W/1M/3M. The Nifty history keeps updating with each capture.
- **Needs attention** — holdings ranked strictly by **rupees changed**, biggest first
  (gains and losses alike), then an overdue Groww sync and stale prices. Holding checks: latest one-day move (funds by NAV date), drop
  from the 90-day high, loss vs cost. A holding only appears when the amount is at least
  0.2% of net worth (min ₹1,000) — a 2% dip in a ₹5L fund outranks a 50% drop in a ₹2,000
  stock. One alert per holding; its other signals are folded in.
- **Click any top tile** (Net worth, Latest move, This week, This month) to see what every
  holding contributed to that number — stocks, funds and ETFs — ranked, split by asset class, new money excluded, with a table view.
  Net worth shows gain since purchase; Latest move shows each holding's last one-day move
  (funds by NAV date).
- **Up next**: when the next Groww sync is due.

**Daily job.** While the app is running, at the time set in Settings (default 18:30 IST)
it refreshes prices, records the day's values, and — if you connect a Telegram bot —
sends a two-line digest to your phone. The scheduler starts with the server
(`src/instrumentation.ts`), so restart `npm run dev` / `npm start` after upgrading.
Keep the app running with `npm run build && npm start` under `launchd` for a truly
hands-off daily record; opening the Home page also captures the day if the job hasn't.

**Telegram in two minutes.** Create a bot with **@BotFather** (copy the token), send
your bot any message, get your chat id from **@userinfobot**, paste both in Settings →
*Daily digest*, then *Send test digest*.

**Phone.** Add the app to your home screen (it ships a web-app manifest); it works on
your LAN via the Network URL that `npm run dev` prints.

## Profiles

PeaK keeps any number of **profiles** — completely separate portfolios, each in its own
SQLite file under `data/`. Use the switcher in the top bar to change profile,
or **Profiles → New profile** to add one (optionally pre-filled with demo data). The
database that existed before profiles were introduced becomes the first profile
(named *Demo portfolio* if it had data). Deleting a profile deletes its file.

## Look-through: what you actually own

**Look-through** splits every fund into what it holds and adds it all up, so you see
"ICICI Bank: ₹1L, 2% of everything" rather than "HDFC Flexi Cap: 10%". One line per
company, however many funds (and your direct shares) hold it; a company's bonds are shown
separately from its shares. Click a line to see which holdings it comes through; open a
fund under *Inside each fund* for its complete list with % of the fund and your rupees.

- Portfolios come from Groww's fund pages and are **month-end** (funds disclose monthly);
  values are today's. They refresh weekly with the daily job, or via *Refresh fund portfolios*.
- Funds are matched by **AMFI scheme code**, shares by **NSE/BSE ticker**, both of which
  come from the Groww sync. A fund held inside a fund is split one level down.
- Anything that can't be split exactly — ETFs (their portfolios aren't published), or a
  fund PeaK can't match — stays as one line. You can link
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
`better-sqlite3` + Drizzle · Recharts, with the Python engine beside it. A local owner
account only, no cloud services.

Outbound calls, all of them lookups by fund code, ticker or name, never amounts:
mfapi.in (fund NAVs), Yahoo Finance (stock prices and indices), Groww's public fund pages
(look-through), and Telegram if you set up the digest.

Set `PEAK_DATA_DIR` to move the data folder (profiles and registry), for example into
iCloud Drive for backup. `PEAK_ENGINE_URL` points the dashboard at a different local
engine address.

Code comments cite rule labels such as `CALC-17` or `SEC-04`. Each is a name for the
rule explained in that comment; there is no separate list.
