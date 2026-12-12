"""Consequence tools: simulate, counterfactual, harvest.

These are what make an agent genuinely capable rather than merely articulate.
An agent with `simulate` can propose a move, see the deterministic tax and
allocation consequence, and revise — instead of asserting that rebalancing
"would improve diversification" without pricing it.

Every number here is computed in Python. The agent chooses *what* to try; it
never computes the outcome.
"""

from __future__ import annotations

import copy
import re
from dataclasses import dataclass
from datetime import date

from . import config
from .analytics import _fifo_open_lots, allocation_drift, inr
from .models import AssetClass, Holding, HoldingKind, Portfolio

_EQUITY_CLASSES = (AssetClass.EQUITY, AssetClass.INTERNATIONAL)


@dataclass
class Action:
    """A proposed trade. `amount` is always a positive rupee figure."""
    kind: str          # "sell" | "buy"
    holding: str       # holding name, or a substring of it
    amount: float
    #: For buying something not already held, the sleeve it belongs to. Without
    #: it a new position cannot be placed in the allocation, which is the whole
    #: point of simulating a purchase.
    asset_class: str | None = None


def _tokens(name: str) -> set[str]:
    return {t for t in re.findall(r"[a-z0-9]+", name.lower()) if len(t) > 1}


def _find(p: Portfolio, name: str) -> tuple[Holding | None, str | None]:
    """Resolve a holding by name. Returns (holding, problem).

    Token-based rather than substring: a raw `in` test matched "X Fund" to
    "UTI Nifty 50 Index Fund", because "inde(x fund)" contains it. Applying a
    trade to a silently mis-resolved holding is the worst failure this module
    could have, so an ambiguous name is refused rather than resolved to the
    first candidate.
    """
    lowered = name.lower().strip()
    for h in p.holdings:
        if h.name.lower() == lowered:
            return h, None

    wanted = _tokens(name)
    if not wanted:
        return None, f"{name!r} is too short to match a holding"

    matches = [h for h in p.holdings if wanted <= _tokens(h.name)]
    if len(matches) == 1:
        return matches[0], None
    if not matches:
        return None, None          # caller decides: unknown, or a new position
    return None, (
        f"{name!r} is ambiguous — it matches "
        f"{', '.join(repr(h.name) for h in matches[:4])}. Use a more specific name."
    )


def _realise_gain(h: Holding, rupees: float, as_of: date) -> dict:
    """FIFO-consume enough units to raise `rupees`, and report the gain.

    Indian capital gains use FIFO, so a partial redemption sells the oldest
    units first — which are usually the most appreciated and the most likely to
    qualify as long-term. That interaction is exactly what makes "just trim the
    winner" more expensive than it looks.
    """
    if not h.nav or h.nav <= 0 or h.value <= 0:
        return {"sellable": False, "reason": "no NAV or zero value"}

    rupees = min(rupees, h.value)
    units_to_sell = rupees / h.nav
    threshold = (
        config.EQUITY_LTCG_MONTHS if h.asset_class in _EQUITY_CLASSES
        else config.NONEQUITY_LTCG_MONTHS
    )

    lt_gain = st_gain = 0.0
    remaining = units_to_sell
    lots = _fifo_open_lots(h)
    if not lots:
        # A demat snapshot with no purchase history: proceeds are known, gain
        # is not. Saying so beats assuming a zero cost basis.
        return {
            "sellable": True,
            "proceeds": round(rupees, 2),
            "gain_known": False,
            "reason": "no purchase history, so realised gain cannot be computed",
        }

    for lot in lots:
        if remaining <= 1e-9:
            break
        take = min(lot.units, remaining)
        remaining -= take
        gain = take * (h.nav - lot.cost_per_unit)
        if lot.months_held(as_of) >= threshold:
            lt_gain += gain
        else:
            st_gain += gain

    return {
        "sellable": True,
        "proceeds": round(rupees, 2),
        "units_sold": round(units_to_sell, 4),
        "gain_known": True,
        "long_term_gain": round(lt_gain, 2),
        "short_term_gain": round(st_gain, 2),
        "is_equity_regime": h.asset_class in _EQUITY_CLASSES,
    }


def _tax_on(realised: list[dict], exemption_available: float) -> dict:
    """Tax on a basket of realisations, applying the LTCG exemption once."""
    eq_lt = sum(r.get("long_term_gain", 0.0) for r in realised
                if r.get("is_equity_regime"))
    eq_st = sum(r.get("short_term_gain", 0.0) for r in realised
                if r.get("is_equity_regime"))
    other_lt = sum(r.get("long_term_gain", 0.0) for r in realised
                   if not r.get("is_equity_regime"))
    other_st = sum(r.get("short_term_gain", 0.0) for r in realised
                   if not r.get("is_equity_regime"))

    exempt_used = min(max(eq_lt, 0.0), exemption_available)
    taxable_lt = max(0.0, eq_lt - exempt_used)
    equity_tax = (taxable_lt * config.EQUITY_LTCG_RATE
                  + max(0.0, eq_st) * config.EQUITY_STCG_RATE)

    return {
        "equity_ltcg_realised": round(eq_lt, 2),
        "equity_stcg_realised": round(eq_st, 2),
        "nonequity_ltcg_realised": round(other_lt, 2),
        "nonequity_stcg_realised": round(other_st, 2),
        "ltcg_exemption_used": round(exempt_used, 2),
        "estimated_equity_tax": round(equity_tax, 2),
        "estimated_equity_tax_inr": inr(equity_tax),
        "nonequity_note": (
            "Non-equity gains are taxed at your slab rate, which this tool "
            "cannot know — they are reported gross and excluded from the tax "
            "figure above."
            if (other_lt or other_st) else None
        ),
    }


def simulate(p: Portfolio, actions: list[Action] | list[dict]) -> dict:
    """Apply proposed trades and report the deterministic consequence.

    Returns allocation before and after, realised gains, the tax bill, and net
    cash. Nothing is mutated — the caller's portfolio is untouched, so an agent
    can explore several options against the same starting point.
    """
    parsed: list[Action] = [
        a if isinstance(a, Action) else Action(
            kind=str(a["kind"]).lower(),
            holding=str(a["holding"]),
            amount=float(a["amount"]),
            asset_class=(str(a["asset_class"]).lower()
                         if a.get("asset_class") else None),
        )
        for a in actions
    ]

    after = copy.deepcopy(p)
    before_alloc = {d.asset_class: d.actual_pct for d in allocation_drift(p)}

    realised: list[dict] = []
    applied: list[dict] = []
    problems: list[str] = []
    new_positions: list[str] = []
    gross_proceeds = gross_outlay = 0.0

    for act in parsed:
        target, ambiguity = _find(after, act.holding)
        if ambiguity:
            problems.append(ambiguity)
            continue

        if target is None and act.kind == "buy":
            # Buying something not currently held is the common case when
            # evaluating a candidate fund, so create the position rather than
            # refusing. An asset class is required: without it the new money
            # can't be placed in the allocation, and guessing a sleeve would
            # silently produce a wrong drift figure.
            if not act.asset_class:
                problems.append(
                    f"{act.holding!r} is not currently held, so buying it needs "
                    f"an asset_class (equity, debt, hybrid, gold, "
                    f"international) to place it in the allocation"
                )
                continue
            try:
                sleeve = AssetClass(act.asset_class)
            except ValueError:
                problems.append(
                    f"Unknown asset_class {act.asset_class!r}; use one of: "
                    f"{', '.join(a.value for a in AssetClass)}"
                )
                continue
            target = Holding(
                name=act.holding, kind=HoldingKind.MUTUAL_FUND,
                asset_class=sleeve, units=0.0, nav=None, value=0.0,
                invested=0.0, source="simulated new position",
            )
            after.holdings.append(target)
            new_positions.append(act.holding)

        if target is None:
            problems.append(f"No holding matches {act.holding!r}")
            continue

        if act.kind == "sell":
            r = _realise_gain(target, act.amount, after.as_of)
            if not r.get("sellable"):
                problems.append(f"{target.name}: {r.get('reason')}")
                continue
            sold = r["proceeds"]
            target.value -= sold
            if target.nav:
                target.units = max(0.0, target.value / target.nav)
            gross_proceeds += sold
            r["holding"] = target.name
            realised.append(r)
            applied.append({"kind": "sell", "holding": target.name,
                            "amount": sold, "amount_inr": inr(sold)})

        elif act.kind == "buy":
            target.value += act.amount
            if target.nav:
                target.units = target.value / target.nav
            gross_outlay += act.amount
            applied.append({"kind": "buy", "holding": target.name,
                            "amount": act.amount, "amount_inr": inr(act.amount)})
        else:
            problems.append(f"Unknown action kind {act.kind!r}; use sell or buy")

    # The exemption is annual and may already be partly consumed by gains the
    # portfolio is sitting on; simulate against the full allowance and say so.
    tax = _tax_on(realised, config.EQUITY_LTCG_EXEMPTION)
    after_alloc = {d.asset_class: d.actual_pct for d in allocation_drift(after)}

    allocation = []
    for ac in sorted(set(before_alloc) | set(after_alloc)):
        b, a = before_alloc.get(ac, 0.0), after_alloc.get(ac, 0.0)
        target_pct = 100.0 * config.TARGET_ALLOCATION.get(ac, 0.0)
        allocation.append({
            "asset_class": ac,
            "before_pct": round(b, 2),
            "after_pct": round(a, 2),
            "target_pct": round(target_pct, 2),
            "drift_before_pp": round(b - target_pct, 2),
            "drift_after_pp": round(a - target_pct, 2),
            "improved": abs(a - target_pct) < abs(b - target_pct),
        })

    net_cash = gross_proceeds - gross_outlay - tax["estimated_equity_tax"]

    # A holding with no purchase history yields unknowable gain. Reporting the
    # tax as 0 without flagging it would read as "this sale is tax-free".
    unknown_gain = [r["holding"] for r in realised if not r.get("gain_known")]
    if unknown_gain:
        tax["gain_unknown_for"] = unknown_gain
        tax["tax_is_understated"] = True
        tax["understatement_note"] = (
            "These holdings have no purchase history, so their realised gain "
            "and the tax on it could not be computed and are NOT included "
            "above. The real tax bill is higher than shown."
        )

    return {
        "actions_applied": applied,
        "new_positions_created": new_positions,
        "problems": problems,
        "value_before": round(p.total_value, 2),
        "value_before_inr": inr(p.total_value),
        "value_after": round(after.total_value, 2),
        "value_after_inr": inr(after.total_value),
        "gross_proceeds": round(gross_proceeds, 2),
        "gross_outlay": round(gross_outlay, 2),
        "tax": tax,
        "net_cash_after_tax": round(net_cash, 2),
        "net_cash_after_tax_inr": inr(net_cash),
        "allocation": allocation,
        "caveats": [
            *(
                ["TAX UNDERSTATED: " + tax["understatement_note"]]
                if unknown_gain else []
            ),
            "Exit loads are not modelled — check each scheme's load period.",
            "The LTCG exemption is applied in full here; if you have already "
            "realised equity gains this financial year, less remains.",
            "Tax rates come from the tool's config and must be verified "
            "against current law.",
        ],
    }


# --- counterfactual ----------------------------------------------------------


def counterfactual(h: Holding, alternative_nav: dict[date, float],
                   alternative_name: str, as_of: date) -> dict | None:
    """What if the same money had gone into a different fund instead?

    Replays your *actual* purchase dates and amounts into `alternative_nav`, so
    the comparison holds timing constant and varies only the fund. This is the
    honest version of "should I have bought the index instead" — it uses the
    cashflows you really made, not a hypothetical lumpsum.
    """
    from .analytics import xirr
    from .market import nav_on
    from .models import INFLOW_KINDS

    buys = sorted(
        [t for t in h.transactions if t.kind in INFLOW_KINDS and t.amount > 0],
        key=lambda t: t.date,
    )
    if not buys:
        return None

    alt_units = 0.0
    flows: list[tuple[date, float]] = []
    priced = skipped = 0
    for t in buys:
        hit = nav_on(alternative_nav, t.date)
        if not hit:
            skipped += 1
            continue
        alt_units += t.amount / hit[1]
        flows.append((t.date, -t.amount))
        priced += 1

    if not flows:
        return None

    end = nav_on(alternative_nav, as_of)
    if not end:
        return None
    alt_value = alt_units * end[1]
    flows.append((as_of, alt_value))

    alt_xirr = xirr(flows)
    actual_xirr = None
    from .analytics import holding_xirr
    actual_xirr = holding_xirr(h, as_of)

    diff_value = h.value - alt_value
    return {
        "holding": h.name,
        "alternative": alternative_name,
        "purchases_replayed": priced,
        "purchases_unpriceable": skipped,
        "your_value": round(h.value, 2),
        "your_value_inr": inr(h.value),
        "alternative_value": round(alt_value, 2),
        "alternative_value_inr": inr(alt_value),
        "difference": round(diff_value, 2),
        "difference_inr": inr(diff_value),
        "your_xirr_pct": round(actual_xirr * 100, 2) if actual_xirr is not None else None,
        "alternative_xirr_pct": round(alt_xirr * 100, 2) if alt_xirr is not None else None,
        "verdict": (
            f"your choice is ahead by {inr(diff_value)}" if diff_value > 0
            else f"the alternative would be ahead by {inr(-diff_value)}"
        ),
        "note": (
            "Same dates, same amounts, different fund. If some purchases "
            "predate the alternative's NAV history they are skipped — check "
            "purchases_unpriceable before drawing conclusions."
        ),
    }


# --- tax-loss / gain harvesting ----------------------------------------------


def harvest_plan(p: Portfolio, target_gain: float | None = None) -> dict:
    """Which specific lots to sell to use up the LTCG exemption tax-free.

    Every financial year a slice of long-term equity gains is exempt. Unused,
    it simply expires. Selling exactly enough to realise it — and optionally
    rebuying — resets your cost basis upward at zero tax cost, reducing the
    bill on the eventual real exit.

    Prescriptive by design: it names lots and rupee amounts, not a bucket total.
    """
    target = config.EQUITY_LTCG_EXEMPTION if target_gain is None else target_gain
    budget = target
    picks = []

    for h in p.holdings:
        if h.asset_class not in _EQUITY_CLASSES or not h.nav:
            continue
        for lot in _fifo_open_lots(h):
            if budget <= 0:
                break
            if lot.months_held(p.as_of) < config.EQUITY_LTCG_MONTHS:
                continue  # short-term gains don't qualify for the exemption
            gain_per_unit = h.nav - lot.cost_per_unit
            if gain_per_unit <= 0:
                continue

            lot_gain = lot.units * gain_per_unit
            use_units = lot.units if lot_gain <= budget else budget / gain_per_unit
            realise = use_units * gain_per_unit
            picks.append({
                "holding": h.name,
                "lot_date": lot.date.isoformat(),
                "units_to_sell": round(use_units, 4),
                "proceeds": round(use_units * h.nav, 2),
                "proceeds_inr": inr(use_units * h.nav),
                "gain_realised": round(realise, 2),
                "gain_realised_inr": inr(realise),
            })
            budget -= realise

    harvested = target - budget
    return {
        "exemption_target": round(target, 2),
        "exemption_target_inr": inr(target),
        "harvestable_now": round(harvested, 2),
        "harvestable_now_inr": inr(harvested),
        "shortfall": round(max(0.0, budget), 2),
        "lots": picks,
        "tax_on_plan": 0.0,
        "note": (
            "These lots are long-term and, up to the exemption, realise tax-free. "
            "Selling and rebuying resets cost basis upward. Watch for exit loads, "
            "the gap in market exposure between sell and rebuy, and the fact that "
            "any equity gains already realised this year reduce the headroom."
            if picks else
            "No long-term equity lots with unrealised gains are available to "
            "harvest right now."
        ),
    }
