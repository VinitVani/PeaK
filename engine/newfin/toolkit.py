"""The tool registry — what an agent is allowed to do.

Each tool is a plain Python function returning JSON-serialisable facts. The
agent decides *which* tools to call and in what order; every number in every
result is computed here, deterministically. That division is what makes an
agent over this system trustworthy rather than merely fluent.

Schemas are plain JSON Schema, which both the Anthropic and Gemini function
calling formats accept.

Design notes:
  * `search_scheme` exists because an agent cannot use AMFI codes it doesn't
    know. Without a lookup tool the whole NAV-based half of the toolkit is
    unreachable.
  * Tools never raise at the agent. Failures come back as {"error": ...} so a
    model can read the problem and adapt instead of the loop dying.
  * Everything reports its own coverage. A tool that silently analyses 60% of
    a portfolio is worse than one that refuses.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date
from typing import Any, Callable

import requests

from . import analytics, behaviour, config, lookthrough, market, scenarios, whatif
from .models import Portfolio

#: Default benchmark: a real, buyable Nifty 50 index fund rather than the raw
#: index, so the comparison is net of the expense ratio you'd actually pay.
DEFAULT_BENCHMARK = ("120716", "UTI Nifty 50 Index Fund - Direct Growth")


#: Always included — an agent cannot orient without these, and they are small.
_CORE_SECTIONS = ("as_of", "investor", "totals", "warnings")


@dataclass
class Context:
    """Everything the tools operate on. Built once per agent session.

    `report_sections` trims what `get_portfolio` returns. The full report is
    ~2,800 tokens and `look_through` alone is nearly half of it, which a tax
    specialist never reads. That waste is not merely cost: Groq's free tier caps
    tokens per *minute* at 8,000, and an untrimmed report plus tool schemas plus
    accumulated history exceeds it mid-run. Scoping keeps agents inside the
    window and sharpens their focus.
    """
    portfolio: Portfolio
    fund_holdings: list = field(default_factory=list)
    report_sections: tuple[str, ...] | None = None

    @property
    def report(self) -> dict:
        full = analytics.build_report(
            self.portfolio, fund_holdings=self.fund_holdings or None
        )
        if not self.report_sections:
            return full
        keep = set(_CORE_SECTIONS) | set(self.report_sections)
        trimmed = {k: v for k, v in full.items() if k in keep}
        omitted = sorted(set(full) - keep)
        if omitted:
            trimmed["_omitted_sections"] = omitted
            trimmed["_note"] = (
                "Sections outside your speciality were omitted to stay within "
                "token limits. Another specialist covers them."
            )
        return trimmed

    def scoped(self, sections: tuple[str, ...] | None) -> "Context":
        """A view of the same data with the report trimmed."""
        return Context(portfolio=self.portfolio,
                       fund_holdings=self.fund_holdings,
                       report_sections=sections)

    def find_holding(self, name: str):
        lowered = (name or "").lower().strip()
        if not lowered:
            return None
        for h in self.portfolio.holdings:
            if h.name.lower() == lowered:
                return h
        matches = [h for h in self.portfolio.holdings if lowered in h.name.lower()]
        return matches[0] if matches else None


@dataclass
class Tool:
    name: str
    description: str
    parameters: dict
    fn: Callable[..., Any]


# --- tool implementations ----------------------------------------------------


def _get_portfolio(ctx: Context) -> dict:
    return ctx.report


#: Indian mutual fund abbreviations. AMFI scheme names are spelled out, so a
#: query using the abbreviation an investor actually types returns nothing —
#: "HDFC BAF" matched 0 schemes while "HDFC Balanced Advantage" matched 4.
_ABBREVIATIONS = {
    "baf": "Balanced Advantage",
    "bafs": "Balanced Advantage",
    "elss": "ELSS Tax Saver",
    "fof": "Fund of Fund",
    "mip": "Monthly Income",
    "aggressive hybrid": "Aggressive Hybrid",
    "daaf": "Dynamic Asset Allocation",
    "psu": "PSU",
    "nifty": "Nifty",
    "midcap": "Mid Cap",
    "smallcap": "Small Cap",
    "largecap": "Large Cap",
    "flexicap": "Flexi Cap",
    "multicap": "Multi Cap",
    "sti": "Short Term",
    "lti": "Long Term",
}


def _expand_abbreviations(query: str) -> str | None:
    """Rewrite known abbreviations, or None if nothing changed."""
    words = query.split()
    changed = False
    out = []
    for w in words:
        key = re.sub(r"[^a-z]", "", w.lower())
        if key in _ABBREVIATIONS:
            out.append(_ABBREVIATIONS[key])
            changed = True
        else:
            out.append(w)
    return " ".join(out) if changed else None


def _mfapi_search(query: str) -> list[dict]:
    resp = requests.get(
        "https://api.mfapi.in/mf/search", params={"q": query}, timeout=30
    )
    resp.raise_for_status()
    return resp.json() or []


def _search_scheme(ctx: Context, query: str, limit: int = 10) -> dict:
    """Resolve a fund name to AMFI scheme codes, expanding abbreviations."""
    attempts = [query]
    if expanded := _expand_abbreviations(query):
        attempts.append(expanded)

    rows: list[dict] = []
    used = query
    try:
        for attempt in attempts:
            rows = _mfapi_search(attempt)
            used = attempt
            if rows:
                break
    except Exception as exc:
        return {"error": f"scheme search failed: {exc}"}

    # Direct Growth plans are what almost every analysis wants; surface them
    # first rather than making the agent wade through IDCW variants.
    def rank(row):
        n = row.get("schemeName", "").lower()
        return (0 if ("direct" in n and "growth" in n and "idcw" not in n
                      and "dividend" not in n) else 1)

    rows.sort(key=rank)
    out = {
        "query": query,
        "results": [
            {"amfi_code": str(r.get("schemeCode")), "scheme_name": r.get("schemeName")}
            for r in rows[:limit]
        ],
        "total_matches": len(rows),
    }
    if used != query:
        out["expanded_query"] = used
    if not rows:
        out["hint"] = (
            "No matches. AMFI scheme names are spelled out in full — try the "
            "expanded name (e.g. 'Balanced Advantage' rather than 'BAF') and "
            "drop words like 'Direct' or 'Growth' from the search."
        )
    return out


def _fund_meta(ctx: Context, amfi_code: str) -> dict:
    try:
        meta = market.scheme_meta(amfi_code)
    except Exception as exc:
        return {"error": f"could not fetch metadata: {exc}"}
    return {
        "amfi_code": amfi_code,
        "scheme_name": meta.get("scheme_name"),
        "fund_house": meta.get("fund_house"),
        "scheme_category": meta.get("scheme_category"),
        "scheme_type": meta.get("scheme_type"),
    }


def _simulate(ctx: Context, actions: list[dict]) -> dict:
    try:
        return whatif.simulate(ctx.portfolio, actions)
    except Exception as exc:
        return {"error": f"simulation failed: {exc}"}


def _counterfactual(ctx: Context, holding: str, alternative_amfi_code: str) -> dict:
    h = ctx.find_holding(holding)
    if h is None:
        return {"error": f"no holding matches {holding!r}"}
    try:
        series = market.nav_history(alternative_amfi_code)
        meta = market.scheme_meta(alternative_amfi_code)
    except Exception as exc:
        return {"error": f"could not load alternative fund: {exc}"}

    result = whatif.counterfactual(
        h, series, meta.get("scheme_name", alternative_amfi_code),
        ctx.portfolio.as_of,
    )
    return result or {"error": "holding has no purchase history to replay"}


def _harvest_plan(ctx: Context, target_gain: float | None = None) -> dict:
    return whatif.harvest_plan(ctx.portfolio, target_gain)


def _behaviour_gap(ctx: Context, holding: str | None = None) -> dict:
    targets = (
        [ctx.find_holding(holding)] if holding
        else [h for h in ctx.portfolio.holdings if h.amfi_code and h.transactions]
    )
    targets = [t for t in targets if t is not None]
    if not targets:
        return {"error": "no holdings with both an AMFI code and transaction history"}

    rows, problems = [], []
    for h in targets:
        if not h.amfi_code:
            problems.append(f"{h.name}: no AMFI code")
            continue
        try:
            series = market.nav_history(h.amfi_code)
        except Exception as exc:
            problems.append(f"{h.name}: {exc}")
            continue
        gap = behaviour.behaviour_gap(h, series, ctx.portfolio.as_of)
        if gap:
            rows.append(gap)

    rows.sort(key=lambda r: r["behaviour_gap_pp"])
    return {
        "holdings": rows,
        "problems": problems,
        "explanation": (
            "behaviour_gap_pp is your money-weighted return (XIRR) minus the "
            "fund's own return over the same period. Negative means your timing "
            "cost you; positive means it helped."
        ),
    }


def _drawdown_behaviour(ctx: Context, holding: str) -> dict:
    h = ctx.find_holding(holding)
    if h is None:
        return {"error": f"no holding matches {holding!r}"}
    if not h.amfi_code:
        return {"error": f"{h.name} has no AMFI code"}
    try:
        series = market.nav_history(h.amfi_code)
    except Exception as exc:
        return {"error": str(exc)}
    return behaviour.drawdown_behaviour(h, series) or {
        "error": "not enough purchases to score timing"
    }


def _drawdown_experienced(ctx: Context, holding: str) -> dict:
    h = ctx.find_holding(holding)
    if h is None:
        return {"error": f"no holding matches {holding!r}"}
    if not h.amfi_code:
        return {"error": f"{h.name} has no AMFI code"}
    try:
        series = market.nav_history(h.amfi_code)
    except Exception as exc:
        return {"error": str(exc)}
    return behaviour.drawdown_experienced(h, series) or {
        "error": "insufficient history to compute an experienced drawdown"
    }


def _missed_sip_audit(ctx: Context) -> dict:
    return behaviour.missed_sip_audit(ctx.portfolio)


def _plan_type_audit(ctx: Context, years_ahead: int = 10) -> dict:
    return behaviour.plan_type_audit(ctx.portfolio, years_ahead=years_ahead)


def _stress_test(ctx: Context, window: str) -> dict:
    try:
        return scenarios.stress_test(ctx.portfolio, window)
    except ValueError as exc:
        return {"error": str(exc)}


def _stress_test_all(ctx: Context) -> dict:
    return scenarios.stress_test_all(ctx.portfolio)


def _benchmark(ctx: Context, index_amfi_code: str | None = None,
               index_name: str | None = None) -> dict:
    code = index_amfi_code or DEFAULT_BENCHMARK[0]
    name = index_name or DEFAULT_BENCHMARK[1]
    try:
        return scenarios.benchmark_portfolio(ctx.portfolio, code, name)
    except Exception as exc:
        return {"error": f"benchmark failed: {exc}"}


def _rolling_returns(ctx: Context, amfi_code: str, years: int = 3) -> dict:
    try:
        return scenarios.rolling_returns(amfi_code, years=years)
    except Exception as exc:
        return {"error": str(exc)}


def _sector_exposure(ctx: Context) -> dict:
    if not ctx.fund_holdings:
        return {"error": "no AMC disclosure files loaded — see data/holdings/"}
    return lookthrough.sector_exposure(ctx.portfolio, ctx.fund_holdings)


def _overlap_with_candidate(ctx: Context, candidate_scheme: str) -> dict:
    if not ctx.fund_holdings:
        return {"error": "no AMC disclosure files loaded — see data/holdings/"}
    candidate = lookthrough.match_fund(candidate_scheme, ctx.fund_holdings)
    if candidate is None:
        return {
            "error": f"no disclosure file matches {candidate_scheme!r}",
            "available": [f.scheme_name for f in ctx.fund_holdings],
        }
    return lookthrough.overlap_with_candidate(
        ctx.portfolio, ctx.fund_holdings, candidate
    )


def _list_windows(ctx: Context) -> dict:
    return {
        "windows": [
            {"key": w.key, "label": w.label, "start": w.start.isoformat(),
             "end": w.end.isoformat(), "what_happened": w.what}
            for w in scenarios.WINDOWS
        ]
    }


# --- registry ----------------------------------------------------------------

_NO_ARGS = {"type": "object", "properties": {}, "required": []}

TOOLS: list[Tool] = [
    Tool(
        "get_portfolio",
        "The full computed portfolio report: valuation, XIRR, allocation drift "
        "vs target, concentration, capital-gains buckets, and (when disclosure "
        "files are loaded) stock-level look-through and fund overlap. Start "
        "here — most questions are answerable from this alone.",
        _NO_ARGS,
        _get_portfolio,
    ),
    Tool(
        "search_scheme",
        "Find a mutual fund's AMFI scheme code by name. Needed before any tool "
        "that takes an amfi_code. Direct Growth plans are listed first.",
        {
            "type": "object",
            "properties": {
                "query": {"type": "string",
                          "description": "Fund name or fragment, e.g. 'Parag Parikh Flexi Cap'"},
                "limit": {"type": "integer", "description": "Max results (default 10)"},
            },
            "required": ["query"],
        },
        _search_scheme,
    ),
    Tool(
        "fund_meta",
        "Fund house, SEBI category and scheme type for an AMFI code. Use it to "
        "confirm a code is the fund you think it is, and to find a fund's "
        "category before comparing it to peers.",
        {
            "type": "object",
            "properties": {"amfi_code": {"type": "string"}},
            "required": ["amfi_code"],
        },
        _fund_meta,
    ),
    Tool(
        "simulate",
        "Apply proposed trades and return the deterministic consequence: "
        "allocation before and after, realised capital gains split long/short "
        "term, the estimated tax bill, and net cash. Nothing is mutated, so you "
        "can try several options against the same starting portfolio. Use this "
        "before recommending any trade — it prices the recommendation. You can "
        "buy a fund the investor does not yet hold by supplying asset_class, "
        "which is how you evaluate adding a new fund.",
        {
            "type": "object",
            "properties": {
                "actions": {
                    "type": "array",
                    "description": "Trades to apply.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "kind": {"type": "string", "enum": ["sell", "buy"]},
                            "holding": {"type": "string",
                                        "description": "Existing holding name or a "
                                                       "unique fragment of it; for a "
                                                       "new purchase, the fund's name"},
                            "amount": {"type": "number",
                                       "description": "Positive rupee amount"},
                            "asset_class": {
                                "type": "string",
                                "enum": ["equity", "debt", "hybrid", "gold",
                                         "international", "cash", "other"],
                                "description": "Required only when buying a fund "
                                               "not already held, so the new money "
                                               "can be placed in the allocation. "
                                               "Balanced Advantage and other hybrid "
                                               "funds are 'hybrid'.",
                            },
                        },
                        "required": ["kind", "holding", "amount"],
                    },
                }
            },
            "required": ["actions"],
        },
        _simulate,
    ),
    Tool(
        "counterfactual",
        "Replay the investor's ACTUAL purchase dates and amounts for one "
        "holding into a different fund, and compare outcomes. Holds timing "
        "constant so only fund choice varies — the honest version of 'should I "
        "have bought something else instead'.",
        {
            "type": "object",
            "properties": {
                "holding": {"type": "string", "description": "Existing holding name"},
                "alternative_amfi_code": {
                    "type": "string",
                    "description": "AMFI code of the fund to compare against "
                                   "(use search_scheme to find it)",
                },
            },
            "required": ["holding", "alternative_amfi_code"],
        },
        _counterfactual,
    ),
    Tool(
        "benchmark_portfolio",
        "Replay every purchase across the whole portfolio into an index fund "
        "and compare XIRR. Answers 'is my return actually any good' by holding "
        "cashflow timing constant. Defaults to a Nifty 50 index fund.",
        {
            "type": "object",
            "properties": {
                "index_amfi_code": {"type": "string",
                                    "description": "Optional; defaults to a Nifty 50 index fund"},
                "index_name": {"type": "string", "description": "Optional display name"},
            },
            "required": [],
        },
        _benchmark,
    ),
    Tool(
        "harvest_plan",
        "Name the specific lots to sell to realise long-term equity gains up "
        "to the annual tax-free exemption. Prescriptive: returns lots, units "
        "and rupee amounts, not a bucket total. Unused exemption expires each "
        "financial year.",
        {
            "type": "object",
            "properties": {
                "target_gain": {
                    "type": "number",
                    "description": "Gain to realise. Defaults to the full annual exemption.",
                }
            },
            "required": [],
        },
        _harvest_plan,
    ),
    Tool(
        "behaviour_gap",
        "The investor's money-weighted return (XIRR) versus the fund's own "
        "return over the same holding period. The difference isolates the cost "
        "or benefit of THEIR timing, separate from fund quality. Omit `holding` "
        "to score every eligible holding.",
        {
            "type": "object",
            "properties": {
                "holding": {"type": "string",
                            "description": "Optional; omit to score all holdings"}
            },
            "required": [],
        },
        _behaviour_gap,
    ),
    Tool(
        "drawdown_behaviour",
        "Scores each purchase against where its NAV sat in the fund's trailing "
        "one-year range. A high mean percentile means buying near highs "
        "(momentum chasing); low means buying weakness. A fixed-date SIP should "
        "land mid-range.",
        {
            "type": "object",
            "properties": {"holding": {"type": "string"}},
            "required": ["holding"],
        },
        _drawdown_behaviour,
    ),
    Tool(
        "drawdown_experienced",
        "The worst peak-to-trough fall in the value of the investor's OWN "
        "position, which differs from the fund's headline max drawdown because "
        "it accounts for when they were still accumulating.",
        {
            "type": "object",
            "properties": {"holding": {"type": "string"}},
            "required": ["holding"],
        },
        _drawdown_experienced,
    ),
    Tool(
        "missed_sip_audit",
        "Detect gaps in monthly SIP schedules from purchase dates. A skipped "
        "instalment usually means a failed mandate rather than a deliberate "
        "pause, and nothing else surfaces it. Returns the approximate amount "
        "never invested.",
        _NO_ARGS,
        _missed_sip_audit,
    ),
    Tool(
        "plan_type_audit",
        "Identify Regular-plan holdings (which embed a distributor commission) "
        "versus Direct plans, and estimate the cumulative drag. Detected from "
        "the scheme name in the statement.",
        {
            "type": "object",
            "properties": {
                "years_ahead": {"type": "integer",
                                "description": "Projection horizon, default 10"}
            },
            "required": [],
        },
        _plan_type_audit,
    ),
    Tool(
        "list_stress_windows",
        "List the real historical market windows available for stress testing, "
        "with dates and what happened in each.",
        _NO_ARGS,
        _list_windows,
    ),
    Tool(
        "stress_test",
        "Apply a real historical window's actual NAV movements to the units "
        "currently held. Not a modelled shock — each fund's own recorded "
        "movement through that period. Reports uncovered value for holdings "
        "that did not exist then.",
        {
            "type": "object",
            "properties": {
                "window": {
                    "type": "string",
                    "description": "Window key from list_stress_windows, "
                                   "e.g. 'covid', '2022_rates'",
                }
            },
            "required": ["window"],
        },
        _stress_test,
    ),
    Tool(
        "stress_test_all",
        "Run every historical window and identify the worst case for this "
        "portfolio.",
        _NO_ARGS,
        _stress_test_all,
    ),
    Tool(
        "rolling_returns",
        "Distribution of annualised returns across every rolling window in a "
        "fund's history — min, median, max, and how often a window ended "
        "negative. Shows the range an investor actually faced depending on "
        "entry date, rather than one trailing figure.",
        {
            "type": "object",
            "properties": {
                "amfi_code": {"type": "string"},
                "years": {"type": "integer",
                          "description": "Window length in years, default 3"},
            },
            "required": ["amfi_code"],
        },
        _rolling_returns,
    ),
    Tool(
        "sector_exposure",
        "True sector concentration seen through the funds. Three funds with low "
        "pairwise overlap can still be two-thirds financials. Requires AMC "
        "disclosure files.",
        _NO_ARGS,
        _sector_exposure,
    ),
    Tool(
        "overlap_with_candidate",
        "Before buying a fund, how much would it duplicate the existing book? "
        "Returns a portfolio-weighted overlap figure and which stocks would be "
        "genuinely new. Requires a disclosure file for the candidate.",
        {
            "type": "object",
            "properties": {
                "candidate_scheme": {
                    "type": "string",
                    "description": "Scheme name matching a loaded disclosure file",
                }
            },
            "required": ["candidate_scheme"],
        },
        _overlap_with_candidate,
    ),
]

BY_NAME: dict[str, Tool] = {t.name: t for t in TOOLS}


_FLAVOURS = ("anthropic", "gemini", "openai")


def specs(flavour: str = "anthropic") -> list[dict]:
    """Tool definitions in a provider's function-calling format."""
    if flavour == "anthropic":
        return [
            {"name": t.name, "description": t.description, "input_schema": t.parameters}
            for t in TOOLS
        ]
    if flavour == "gemini":
        return [
            {"name": t.name, "description": t.description, "parameters": t.parameters}
            for t in TOOLS
        ]
    if flavour == "openai":
        # Used by Groq and any other OpenAI-compatible endpoint.
        return [
            {
                "type": "function",
                "function": {
                    "name": t.name,
                    "description": t.description,
                    "parameters": t.parameters,
                },
            }
            for t in TOOLS
        ]
    raise ValueError(
        f"Unknown flavour {flavour!r}; use one of: {', '.join(_FLAVOURS)}"
    )


def spec_name(spec: dict) -> str | None:
    """Tool name from a spec in any flavour, for allowlist filtering."""
    if "function" in spec:                     # openai
        return spec["function"].get("name")
    return spec.get("name")                    # anthropic / gemini


def call(ctx: Context, name: str, arguments: dict | None = None) -> dict:
    """Dispatch a tool call.

    Never raises: an unknown tool or a bad argument comes back as an error dict
    so an agent loop can read it and correct course rather than crashing.
    """
    tool = BY_NAME.get(name)
    if tool is None:
        return {"error": f"Unknown tool {name!r}",
                "available_tools": sorted(BY_NAME)}
    try:
        return tool.fn(ctx, **(arguments or {}))
    except TypeError as exc:
        return {"error": f"Bad arguments for {name}: {exc}",
                "expected_schema": tool.parameters}
    except Exception as exc:
        return {"error": f"{name} failed: {type(exc).__name__}: {exc}"}


def build_context(portfolio: Portfolio) -> Context:
    """Context with AMC disclosure files loaded if present."""
    holdings, _errors = lookthrough.load_holdings_dir(config.HOLDINGS_DIR)
    return Context(portfolio=portfolio, fund_holdings=holdings)
