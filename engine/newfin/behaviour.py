"""Tools that audit the investor, not the funds.

Every platform tells you what your funds did. Almost none tell you what *you*
did — and for most retail investors the gap between the two is larger than the
difference between any two funds they might have picked.

The central measure here is the **behaviour gap**: your money-weighted return
(XIRR, which reflects when you actually put money in) minus the fund's
time-weighted return over the same window (what the fund itself delivered).

  gap < 0   your timing cost you money — typically buying after run-ups,
            pausing contributions during falls
  gap > 0   your timing helped — you added during weakness

This is a fact about your behaviour, not the fund's quality, and it is
actionable in a way "your fund returned 14%" is not.
"""

from __future__ import annotations

import re
import statistics
from dataclasses import dataclass
from datetime import date

from .analytics import inr
from .models import INFLOW_KINDS, Holding, Portfolio

#: A monthly SIP should recur every ~30 days. Beyond this, treat it as a gap.
_SIP_GAP_DAYS = 45
#: Minimum instalments before a series is confidently a SIP rather than
#: occasional lumpsums.
_MIN_SIP_TXNS = 4


# --- behaviour gap -----------------------------------------------------------


def time_weighted_return(nav_series: dict[date, float], start: date,
                         end: date) -> float | None:
    """Annualised return the fund itself delivered between two dates.

    This is what a lumpsum investor who bought at `start` and held to `end`
    would have earned — the fund's own performance, independent of when the
    investor added money.
    """
    from .market import nav_on

    a = nav_on(nav_series, start)
    b = nav_on(nav_series, end)
    if not a or not b:
        return None
    nav_start, nav_end = a[1], b[1]
    days = (b[0] - a[0]).days
    if days <= 0 or nav_start <= 0:
        return None
    return (nav_end / nav_start) ** (365.0 / days) - 1.0


def behaviour_gap(h: Holding, nav_series: dict[date, float],
                  as_of: date) -> dict | None:
    """Isolate the effect of *when* you invested, holding the fund constant.

    Both figures are derived from the fund's own NAV series:

      timed    your actual contribution dates and amounts, priced on that
               series — what your schedule achieved in this fund
      fund     the same period held from start to finish

    Pricing both sides on one series is what makes the difference attributable
    to timing alone. Deriving the terminal value from `h.value` instead would
    fold in any disagreement between the statement's NAV and the series, which
    shows up as a spurious gap — and would give a single lumpsum a non-zero
    result, which is impossible by definition.

    Your *actual* XIRR, computed from the units you really hold, is reported
    separately by the portfolio report; it can differ slightly because of stamp
    duty, exit loads and rounding.
    """
    from .analytics import xirr
    from .market import nav_on

    buys = [t for t in h.transactions
            if t.kind in INFLOW_KINDS and t.amount > 0]
    if not buys:
        return None

    first = min(t.date for t in buys)
    end = nav_on(nav_series, as_of)
    if not end:
        return None

    units = 0.0
    flows: list[tuple[date, float]] = []
    for t in buys:
        hit = nav_on(nav_series, t.date)
        if not hit:
            continue
        units += t.amount / hit[1]
        # Date the flow at the NAV date actually used, not the transaction
        # date. When a purchase falls on a market holiday the two differ, and
        # a one-day mismatch is enough to give a lumpsum a spurious non-zero
        # gap once annualised.
        flows.append((hit[0], -t.amount))
    if not flows:
        return None
    flows.append((end[0], units * end[1]))

    mine = xirr(flows)
    priced_first = min(d for d, _ in flows)
    fund = time_weighted_return(nav_series, priced_first, as_of)
    if mine is None or fund is None:
        return None

    gap = mine - fund
    return {
        "holding": h.name,
        "first_investment": first.isoformat(),
        "contributions": len(flows) - 1,
        "your_timed_return_pct": round(mine * 100, 2),
        "fund_return_pct": round(fund * 100, 2),
        "behaviour_gap_pp": round(gap * 100, 2),
        "verdict": (
            "your timing added value" if gap > 0.005
            else "your timing cost you" if gap < -0.005
            else "timing was neutral"
        ),
        "basis": (
            "Both figures priced on this fund's own NAV series, so the gap is "
            "attributable to contribution timing alone. A single lumpsum "
            "necessarily scores zero."
        ),
    }


# --- contribution behaviour during drawdowns ---------------------------------


def drawdown_behaviour(h: Holding, nav_series: dict[date, float]) -> dict | None:
    """Did you invest more or less when the fund was down?

    Each purchase is scored against where its NAV sat in the fund's trailing
    one-year range. Consistently buying near the top of the range is momentum
    chasing; buying near the bottom is contrarian discipline. A pure
    fixed-date SIP lands mid-range by construction, which is the point of one.
    """
    from .market import nav_on

    buys = [t for t in h.transactions if t.kind in INFLOW_KINDS and t.amount > 0]
    if len(buys) < 3:
        return None

    dates = sorted(nav_series)
    percentiles: list[float] = []
    for t in buys:
        hit = nav_on(nav_series, t.date)
        if not hit:
            continue
        when, nav = hit
        window = [nav_series[d] for d in dates
                  if (when - d).days in range(0, 366)]
        if len(window) < 30:
            continue
        lo, hi = min(window), max(window)
        if hi <= lo:
            continue
        percentiles.append(100.0 * (nav - lo) / (hi - lo))

    if len(percentiles) < 3:
        return None

    mean = statistics.fmean(percentiles)
    return {
        "holding": h.name,
        "purchases_scored": len(percentiles),
        "mean_nav_percentile": round(mean, 1),
        "interpretation": (
            "buying near 1-year highs — momentum chasing" if mean >= 70
            else "buying near 1-year lows — contrarian" if mean <= 30
            else "spread across the range, as a disciplined SIP should be"
        ),
    }


# --- SIP health --------------------------------------------------------------


def missed_sip_audit(p: Portfolio) -> dict:
    """Find gaps in what look like monthly SIP schedules.

    A skipped instalment usually means a failed mandate — insufficient balance,
    an expired e-mandate, a bank change. It is silent: no platform tells you,
    and the shortfall compounds. Detected purely from purchase dates already in
    the CAS.
    """
    findings = []
    for h in p.holdings:
        buys = sorted(t.date for t in h.transactions
                      if t.kind in INFLOW_KINDS)
        if len(buys) < _MIN_SIP_TXNS:
            continue

        intervals = [(buys[i + 1] - buys[i]).days for i in range(len(buys) - 1)]
        median = statistics.median(intervals)
        # Only judge series that actually look monthly.
        if not (20 <= median <= 40):
            continue

        gaps = []
        for i, days in enumerate(intervals):
            if days > _SIP_GAP_DAYS:
                gaps.append({
                    "after": buys[i].isoformat(),
                    "resumed": buys[i + 1].isoformat(),
                    "days_skipped": days,
                    "instalments_missed": max(1, round(days / median) - 1),
                })

        if gaps:
            typical = statistics.median(
                [t.amount for t in h.transactions if t.kind in INFLOW_KINDS]
            )
            missed = sum(g["instalments_missed"] for g in gaps)
            findings.append({
                "holding": h.name,
                "median_interval_days": median,
                "gaps": gaps,
                "total_instalments_missed": missed,
                "approx_amount_not_invested": round(missed * typical, 2),
                "approx_amount_not_invested_inr": inr(missed * typical),
            })

    return {
        "schemes_with_gaps": len(findings),
        "findings": findings,
        "note": (
            "A gap usually means a failed mandate rather than a deliberate "
            "pause. Check with the AMC or your bank before assuming intent."
        ),
    }


# --- plan type ---------------------------------------------------------------

_REGULAR_RE = re.compile(r"\bregular\b", re.I)
_DIRECT_RE = re.compile(r"\bdirect\b", re.I)

#: Typical expense-ratio gap between Regular and Direct plans of the same
#: scheme. Real gaps run 0.5-1.2pp depending on category and AMC; this is a
#: mid-range estimate and the output says so.
_ASSUMED_TER_GAP = 0.0075


def plan_type_audit(p: Portfolio, years_ahead: int = 10) -> dict:
    """Flag Regular-plan holdings and size the commission drag.

    Regular plans embed a distributor commission in the expense ratio for a
    scheme that is otherwise identical to its Direct counterpart. Many
    investors hold them without knowing, because the only visible difference is
    one word in the scheme name — which the CAS does carry.
    """
    regular, direct, unknown = [], [], []
    for h in p.holdings:
        if not h.name:
            continue
        if _DIRECT_RE.search(h.name):
            direct.append(h)
        elif _REGULAR_RE.search(h.name):
            regular.append(h)
        else:
            unknown.append(h.name)

    regular_value = sum(h.value for h in regular)
    annual = regular_value * _ASSUMED_TER_GAP
    # Compounded opportunity cost, not a simple multiple: the fee is charged on
    # a balance that would otherwise have grown.
    projected = sum(annual * ((1.10) ** y) for y in range(years_ahead))

    return {
        "regular_plan_holdings": [
            {"name": h.name, "value": round(h.value, 2), "value_inr": inr(h.value)}
            for h in regular
        ],
        "direct_plan_count": len(direct),
        "unclassified": unknown,
        "regular_plan_value": round(regular_value, 2),
        "regular_plan_value_inr": inr(regular_value),
        "assumed_ter_gap_pct": round(_ASSUMED_TER_GAP * 100, 2),
        "estimated_annual_drag": round(annual, 2),
        "estimated_annual_drag_inr": inr(annual),
        "estimated_drag_over_years": years_ahead,
        "estimated_cumulative_drag": round(projected, 2),
        "estimated_cumulative_drag_inr": inr(projected),
        "note": (
            "The TER gap is an assumption, not a looked-up figure — verify each "
            "scheme's actual Direct and Regular expense ratios. Switching plans "
            "is a redemption and repurchase, so it triggers capital gains tax "
            "and any exit load."
            if regular else
            "All classifiable holdings are Direct plans — no commission drag."
        ),
    }


# --- experienced drawdown ----------------------------------------------------


@dataclass
class _Point:
    when: date
    value: float


def drawdown_experienced(h: Holding, nav_series: dict[date, float]) -> dict | None:
    """The worst peak-to-trough fall in the value of *your* units.

    Different from the fund's headline max drawdown, which assumes you held the
    full position from the start. If you were still accumulating through a
    crash, your rupee loss was smaller than the fund's percentage fall — and if
    you lumpsummed just before one, larger.
    """
    from .market import nav_on

    txns = sorted(
        [t for t in h.transactions if t.units],
        key=lambda t: t.date,
    )
    if not txns:
        return None

    dates = sorted(d for d in nav_series if d >= txns[0].date)
    if len(dates) < 30:
        return None

    curve: list[_Point] = []
    units = 0.0
    idx = 0
    for d in dates:
        while idx < len(txns) and txns[idx].date <= d:
            t = txns[idx]
            units += abs(t.units or 0.0) if t.kind in INFLOW_KINDS else -abs(t.units or 0.0)
            idx += 1
        if units > 0:
            curve.append(_Point(d, units * nav_series[d]))

    if len(curve) < 30:
        return None

    peak = curve[0]
    worst = {"depth_pct": 0.0}
    for pt in curve:
        if pt.value > peak.value:
            peak = pt
        elif peak.value > 0:
            depth = 100.0 * (peak.value - pt.value) / peak.value
            if depth > worst["depth_pct"]:
                worst = {
                    "depth_pct": depth,
                    "peak_date": peak.when,
                    "peak_value": peak.value,
                    "trough_date": pt.when,
                    "trough_value": pt.value,
                }

    if worst["depth_pct"] <= 0:
        return None

    return {
        "holding": h.name,
        "max_drawdown_pct": round(worst["depth_pct"], 2),
        "peak_date": worst["peak_date"].isoformat(),
        "peak_value_inr": inr(worst["peak_value"]),
        "trough_date": worst["trough_date"].isoformat(),
        "trough_value_inr": inr(worst["trough_value"]),
        "rupees_lost_at_trough": round(worst["peak_value"] - worst["trough_value"], 2),
        "rupees_lost_at_trough_inr": inr(worst["peak_value"] - worst["trough_value"]),
        "note": (
            "This is the fall in your own position value, which differs from the "
            "fund's headline drawdown because it accounts for when you were "
            "still accumulating."
        ),
    }
