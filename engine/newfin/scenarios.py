"""Scenario tools: historical stress tests, benchmarking, return consistency.

The distinguishing idea here is that nothing is modelled or assumed. A stress
test does not apply a hypothetical "-30% equity shock"; it takes each fund's
*real* NAV movement through a *real* historical window and applies it to the
units you hold today. "Your current book would have fallen 31% between 19 Feb
and 23 Mar 2020" is a fact about your funds, not a risk model.

Same for benchmarking: rather than compare your XIRR to an index's calendar
return, we replay your actual cashflow dates into an index fund. Timing is held
constant so only the fund choice varies.
"""

from __future__ import annotations

import statistics
from dataclasses import dataclass
from datetime import date, timedelta

from .analytics import inr, xirr
from .models import INFLOW_KINDS, Portfolio


@dataclass(frozen=True)
class Window:
    key: str
    label: str
    start: date
    end: date
    what: str


#: Real drawdown windows in Indian markets. Peak-to-trough dates, not calendar
#: years — a calendar year can hide a violent intra-year fall.
WINDOWS: tuple[Window, ...] = (
    Window("covid", "COVID crash", date(2020, 2, 19), date(2020, 3, 23),
           "Nifty fell ~38% in five weeks — the fastest major drawdown on record."),
    Window("2022_rates", "2022 rate-hike selloff", date(2022, 1, 17),
           date(2022, 6, 17),
           "Global tightening; a grinding ~18% fall over five months."),
    Window("election_2024", "2024 election result day", date(2024, 6, 3),
           date(2024, 6, 4),
           "Single-session shock of roughly -6% on an unexpected result."),
    Window("demonetisation", "Demonetisation", date(2016, 11, 8),
           date(2016, 12, 26),
           "Domestic liquidity shock; mid and small caps hit hardest."),
    Window("taper_2013", "2013 taper tantrum", date(2013, 5, 22),
           date(2013, 8, 28),
           "Rupee and rate shock; a stress test for debt funds as well."),
)

WINDOWS_BY_KEY = {w.key: w for w in WINDOWS}


def stress_test(p: Portfolio, window_key: str,
                nav_loader=None) -> dict:
    """Apply a real historical window's NAV movement to your current holdings.

    Each fund's own NAV change across the window is applied to the units you
    hold today. Holdings that did not exist then are reported as uncovered
    rather than assumed flat — a portfolio of new funds cannot be stress-tested
    against 2013, and pretending otherwise would understate risk.
    """
    from . import market

    window = WINDOWS_BY_KEY.get(window_key)
    if window is None:
        raise ValueError(
            f"Unknown window {window_key!r}. Options: "
            f"{', '.join(WINDOWS_BY_KEY)}"
        )

    loader = nav_loader or market.nav_history
    rows, uncovered = [], []
    covered_value = impacted_value = 0.0

    for h in p.holdings:
        if h.value <= 0:
            continue
        if not h.amfi_code:
            uncovered.append({"holding": h.name, "reason": "no AMFI code"})
            continue
        try:
            series = loader(h.amfi_code)
        except Exception as exc:
            uncovered.append({"holding": h.name, "reason": f"NAV unavailable: {exc}"})
            continue

        a = market.nav_on(series, window.start)
        b = market.nav_on(series, window.end)
        if not a or not b or a[1] <= 0:
            uncovered.append({
                "holding": h.name,
                "reason": "fund has no NAV in this window (likely launched later)",
            })
            continue

        change = (b[1] - a[1]) / a[1]
        hypothetical = h.value * (1.0 + change)
        rows.append({
            "holding": h.name,
            "asset_class": h.asset_class.value,
            "nav_change_pct": round(change * 100, 2),
            "value_now": round(h.value, 2),
            "value_now_inr": inr(h.value),
            "value_after": round(hypothetical, 2),
            "value_after_inr": inr(hypothetical),
            "change": round(hypothetical - h.value, 2),
            "change_inr": inr(hypothetical - h.value),
        })
        covered_value += h.value
        impacted_value += hypothetical

    uncovered_value = p.total_value - covered_value
    total_change = impacted_value - covered_value
    rows.sort(key=lambda r: r["change"])

    return {
        "window": {
            "key": window.key,
            "label": window.label,
            "start": window.start.isoformat(),
            "end": window.end.isoformat(),
            "what_happened": window.what,
        },
        "covered_value": round(covered_value, 2),
        "covered_value_inr": inr(covered_value),
        "uncovered_value": round(uncovered_value, 2),
        "uncovered_value_inr": inr(uncovered_value),
        "uncovered": uncovered,
        "value_after": round(impacted_value, 2),
        "value_after_inr": inr(impacted_value),
        "change": round(total_change, 2),
        "change_inr": inr(total_change),
        "change_pct": round(100.0 * total_change / covered_value, 2)
        if covered_value else None,
        "holdings": rows,
        "note": (
            "Real NAV movements from this window applied to the units you hold "
            "today. Percentages cover only `covered_value`; anything in "
            "`uncovered` is excluded, so a large uncovered figure means the "
            "headline understates your true exposure."
        ),
    }


def stress_test_all(p: Portfolio, nav_loader=None) -> dict:
    """Run every historical window, worst first."""
    results = []
    for w in WINDOWS:
        try:
            results.append(stress_test(p, w.key, nav_loader=nav_loader))
        except Exception as exc:  # a single bad window shouldn't kill the sweep
            results.append({"window": {"key": w.key, "label": w.label},
                            "error": str(exc)})
    ranked = sorted(
        [r for r in results if r.get("change_pct") is not None],
        key=lambda r: r["change_pct"],
    )
    return {
        "worst_case": ranked[0] if ranked else None,
        "scenarios": results,
    }


# --- benchmarking ------------------------------------------------------------


def benchmark_portfolio(p: Portfolio, index_amfi_code: str,
                        index_name: str, nav_loader=None) -> dict:
    """Replay every purchase you made into an index fund instead.

    Answers the question the whole tool implicitly asks — is my return any
    good? — by holding timing constant. Your cashflow dates and amounts go into
    the index fund, and the resulting XIRR is directly comparable to yours
    because it faced the same market on the same days.
    """
    from . import market

    loader = nav_loader or market.nav_history
    series = loader(index_amfi_code)

    mine: list[tuple[date, float]] = []
    index_units = 0.0
    covered_value = 0.0
    priced = skipped = 0

    for h in p.holdings:
        if not h.has_transaction_history:
            continue
        covered_value += h.value
        for t in h.transactions:
            if t.kind not in INFLOW_KINDS or t.amount <= 0:
                continue
            mine.append((t.date, -t.amount))
            hit = market.nav_on(series, t.date)
            if hit:
                index_units += t.amount / hit[1]
                priced += 1
            else:
                skipped += 1

    if not mine:
        return {"error": "No transaction history to benchmark against."}

    end = market.nav_on(series, p.as_of)
    if not end:
        return {"error": "No index NAV available for the valuation date."}

    index_value = index_units * end[1]
    my_flows = mine + [(p.as_of, covered_value)]
    index_flows = mine + [(p.as_of, index_value)]

    my_xirr = xirr(my_flows)
    ix_xirr = xirr(index_flows)
    invested = sum(-a for _, a in mine)
    diff = covered_value - index_value

    return {
        "index": index_name,
        "invested": round(invested, 2),
        "invested_inr": inr(invested),
        "purchases_replayed": priced,
        "purchases_unpriceable": skipped,
        "your_value": round(covered_value, 2),
        "your_value_inr": inr(covered_value),
        "index_value": round(index_value, 2),
        "index_value_inr": inr(index_value),
        "your_xirr_pct": round(my_xirr * 100, 2) if my_xirr is not None else None,
        "index_xirr_pct": round(ix_xirr * 100, 2) if ix_xirr is not None else None,
        "outperformance_pp": round((my_xirr - ix_xirr) * 100, 2)
        if (my_xirr is not None and ix_xirr is not None) else None,
        "difference": round(diff, 2),
        "difference_inr": inr(diff),
        "verdict": (
            f"you are ahead of {index_name} by {inr(diff)}" if diff > 0
            else f"{index_name} would be ahead by {inr(-diff)}"
        ),
        "note": (
            "Covers only holdings with transaction history — direct equity from "
            "a demat statement is excluded. Same dates and amounts into the "
            "index, so this isolates fund choice from timing. An index fund's "
            "NAV is used rather than the raw index, so it is net of that fund's "
            "own expense ratio — i.e. what you could actually have bought."
        ),
    }


# --- return consistency ------------------------------------------------------


def rolling_returns(amfi_code: str, years: int = 3,
                    nav_loader=None) -> dict:
    """Distribution of returns across every rolling window in the fund's life.

    A single trailing figure is one sample and can be luck. Rolling windows show
    the range an investor actually faced depending on entry date — including how
    often the window ended negative, which is the number that matters for
    whether you could have held on.
    """
    from . import market

    loader = nav_loader or market.nav_history
    series = loader(amfi_code)
    dates = sorted(series)
    if not dates:
        return {"error": "empty NAV series"}

    span = timedelta(days=365 * years)
    returns: list[float] = []
    # Step weekly: daily windows are ~250x redundant and dominated by noise.
    for i in range(0, len(dates), 5):
        start = dates[i]
        target = start + span
        if target > dates[-1]:
            break
        hit = market.nav_on(series, target)
        if not hit:
            continue
        nav_a, nav_b = series[start], hit[1]
        if nav_a <= 0:
            continue
        actual_days = (hit[0] - start).days
        if actual_days <= 0:
            continue
        returns.append((nav_b / nav_a) ** (365.0 / actual_days) - 1.0)

    if len(returns) < 10:
        return {
            "error": f"only {len(returns)} rolling {years}-year windows "
                     f"available — fund history is too short"
        }

    negative = [r for r in returns if r < 0]
    return {
        "amfi_code": amfi_code,
        "window_years": years,
        "windows_analysed": len(returns),
        "history_from": dates[0].isoformat(),
        "history_to": dates[-1].isoformat(),
        "min_pct": round(min(returns) * 100, 2),
        "median_pct": round(statistics.median(returns) * 100, 2),
        "max_pct": round(max(returns) * 100, 2),
        "negative_windows": len(negative),
        "negative_window_share_pct": round(100.0 * len(negative) / len(returns), 1),
        "note": (
            f"Across every {years}-year holding period in this fund's history, "
            f"annualised returns ranged from {round(min(returns) * 100, 1)}% to "
            f"{round(max(returns) * 100, 1)}%. "
            + (f"{len(negative)} of {len(returns)} windows ended negative."
               if negative else "No window ended negative.")
        ),
    }
