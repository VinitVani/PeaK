"""Deterministic portfolio analytics.

Everything the advisor reasons about is computed here, in plain Python. The
LLM never does arithmetic on money — it receives these results as facts and
explains them. That boundary is the whole point of the design.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date

from . import config
from .models import (
    INFLOW_KINDS,
    AssetClass,
    Holding,
    Portfolio,
    TxnKind,
)

DAYS_PER_YEAR = 365.0


def inr(value: float | None) -> str | None:
    """Indian-grouped rupee string: 1418514.32 -> '₹14,18,514'.

    The report carries these alongside the raw numbers so the LLM can quote a
    ready-made string instead of grouping digits itself. Models get Indian
    lakh/crore grouping wrong in a way that looks plausible — an observed
    failure was ₹14,18,514 rendered as ₹1,41,851.432.
    """
    if value is None:
        return None
    neg = value < 0
    whole = f"{abs(value):.0f}"
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        parts = []
        while len(head) > 2:
            parts.insert(0, head[-2:])
            head = head[:-2]
        if head:
            parts.insert(0, head)
        whole = ",".join(parts) + "," + tail
    return f"{'-' if neg else ''}₹{whole}"


# --- XIRR --------------------------------------------------------------------


def _npv(rate: float, flows: list[tuple[date, float]], t0: date) -> float:
    total = 0.0
    for when, amount in flows:
        years = (when - t0).days / DAYS_PER_YEAR
        total += amount / ((1.0 + rate) ** years)
    return total


def xirr(flows: list[tuple[date, float]],
         low: float = -0.9999, high: float = 100.0,
         tol: float = 1e-7, max_iter: int = 400) -> float | None:
    """Money-weighted annualised return for irregularly timed cashflows.

    Sign convention: negative = money out of your pocket (a purchase),
    positive = money in (a redemption, or the current value at the end).

    Solved by bisection rather than Newton-Raphson. Newton is faster but can
    diverge on the long, lumpy SIP histories that are typical here, and a
    silently wrong return number is worse than a slightly slower one.

    Returns None when there is no sign change in the cashflows (no root
    exists) or the root cannot be bracketed.
    """
    if len(flows) < 2:
        return None

    flows = sorted(flows, key=lambda f: f[0])
    if not (any(a < 0 for _, a in flows) and any(a > 0 for _, a in flows)):
        return None  # all-in or all-out: rate is undefined

    t0 = flows[0][0]
    f_low, f_high = _npv(low, flows, t0), _npv(high, flows, t0)
    if f_low * f_high > 0:
        return None  # root not bracketed — pathological cashflows

    for _ in range(max_iter):
        mid = (low + high) / 2.0
        f_mid = _npv(mid, flows, t0)
        if abs(f_mid) < tol or (high - low) / 2.0 < tol:
            return mid
        if f_low * f_mid < 0:
            high = mid
        else:
            low, f_low = mid, f_mid
    return (low + high) / 2.0


def holding_cashflows(h: Holding, as_of: date) -> list[tuple[date, float]]:
    """Transaction cashflows plus today's value as the terminal inflow."""
    flows = [(t.date, t.signed_cashflow) for t in h.transactions if t.is_cashflow]
    if flows and h.value > 0:
        flows.append((as_of, h.value))
    return flows


def holding_xirr(h: Holding, as_of: date) -> float | None:
    return xirr(holding_cashflows(h, as_of))


def portfolio_xirr(p: Portfolio) -> tuple[float | None, float, float]:
    """Portfolio-level XIRR.

    Returns (rate, value_covered, value_excluded). Holdings without
    transaction history — anything from an NSDL/CDSL demat snapshot — cannot
    contribute and are reported as excluded rather than silently dropped.
    """
    flows: list[tuple[date, float]] = []
    covered = excluded = 0.0

    for h in p.holdings:
        if h.has_transaction_history:
            flows.extend((t.date, t.signed_cashflow)
                         for t in h.transactions if t.is_cashflow)
            covered += h.value
        else:
            excluded += h.value

    if covered > 0:
        flows.append((p.as_of, covered))

    return xirr(flows), covered, excluded


# --- Allocation --------------------------------------------------------------


@dataclass
class Drift:
    asset_class: str
    actual_pct: float
    target_pct: float
    value: float

    @property
    def drift_pp(self) -> float:
        """Drift in percentage points. Positive = overweight."""
        return self.actual_pct - self.target_pct

    @property
    def breached(self) -> bool:
        return abs(self.drift_pp) > config.REBALANCE_BAND_PCT

    @property
    def rebalance_amount(self) -> float:
        """Rupees to sell (positive) or buy (negative) to hit target."""
        return self.value - (self.target_pct / 100.0) * self._total

    _total: float = 0.0


def allocation_drift(p: Portfolio) -> list[Drift]:
    total = p.total_value
    if total <= 0:
        return []

    by_class = p.by_asset_class()
    classes = set(by_class) | {AssetClass(k) for k in config.TARGET_ALLOCATION}

    rows = []
    for ac in classes:
        value = by_class.get(ac, 0.0)
        rows.append(Drift(
            asset_class=ac.value,
            actual_pct=100.0 * value / total,
            target_pct=100.0 * config.TARGET_ALLOCATION.get(ac.value, 0.0),
            value=value,
            _total=total,
        ))
    return sorted(rows, key=lambda d: -abs(d.drift_pp))


def concentration(p: Portfolio, top_n: int = 5) -> list[tuple[str, float, float]]:
    """Largest positions as (name, value, pct of portfolio)."""
    total = p.total_value
    if total <= 0:
        return []
    ranked = sorted(p.holdings, key=lambda h: -h.value)[:top_n]
    return [(h.name, h.value, 100.0 * h.value / total) for h in ranked]


# --- Tax ---------------------------------------------------------------------


@dataclass
class Lot:
    """An open purchase lot, for FIFO capital-gains matching."""
    date: date
    units: float
    cost_per_unit: float

    def months_held(self, as_of: date) -> float:
        return (as_of - self.date).days / 30.44


@dataclass
class TaxPosition:
    holding: str
    asset_class: str
    long_term_gain: float = 0.0
    short_term_gain: float = 0.0
    long_term_value: float = 0.0
    short_term_value: float = 0.0
    lots_pending_long_term: list[tuple[date, float, float]] = field(default_factory=list)


def _fifo_open_lots(h: Holding) -> list[Lot]:
    """Replay transactions to find which purchase lots are still open.

    Indian capital gains use FIFO for mutual funds and demat equity, so lots
    are consumed oldest-first by every redemption or switch-out.
    """
    lots: list[Lot] = []
    for t in sorted(h.transactions, key=lambda x: x.date):
        if not t.units:
            continue
        if t.kind in INFLOW_KINDS:
            cost_per_unit = t.nav if t.nav else (t.amount / t.units if t.units else 0.0)
            lots.append(Lot(date=t.date, units=abs(t.units),
                            cost_per_unit=float(cost_per_unit)))
        elif t.kind in {TxnKind.SELL, TxnKind.SWITCH_OUT}:
            to_consume = abs(t.units)
            while to_consume > 1e-9 and lots:
                oldest = lots[0]
                take = min(oldest.units, to_consume)
                oldest.units -= take
                to_consume -= take
                if oldest.units <= 1e-9:
                    lots.pop(0)
    return lots


def _has_tax_lots(h: Holding) -> bool:
    """Whether this holding can be split into long- and short-term at all.

    A gain has no long/short split without lot dates, so a demat snapshot is
    genuinely unassessable rather than tax-free. `build_report` uses this to
    state what the tax figures exclude, and it lives here — beside the only
    other place that decides it — so the two cannot drift apart.
    """
    return bool(h.transactions) and bool(h.nav)


def tax_positions(p: Portfolio) -> list[TaxPosition]:
    """Unrealised gains split into long- and short-term, if sold at `as_of`."""
    out = []
    for h in p.holdings:
        if not _has_tax_lots(h):
            continue

        threshold = (
            config.EQUITY_LTCG_MONTHS
            if h.asset_class in (AssetClass.EQUITY, AssetClass.INTERNATIONAL)
            else config.NONEQUITY_LTCG_MONTHS
        )

        pos = TaxPosition(holding=h.name, asset_class=h.asset_class.value)
        for lot in _fifo_open_lots(h):
            if lot.units <= 1e-9:
                continue
            value = lot.units * h.nav
            gain = value - (lot.units * lot.cost_per_unit)
            months = lot.months_held(p.as_of)

            if months >= threshold:
                pos.long_term_gain += gain
                pos.long_term_value += value
            else:
                pos.short_term_gain += gain
                pos.short_term_value += value
                # Flag lots that turn long-term within 90 days — deferring a
                # sale past that date can materially change the tax rate.
                days_to_lt = (threshold - months) * 30.44
                if 0 < days_to_lt <= 90:
                    pos.lots_pending_long_term.append(
                        (lot.date, round(days_to_lt), gain)
                    )
        out.append(pos)
    return out


def tax_summary(positions: list[TaxPosition]) -> dict[str, float]:
    """Rough tax if the whole book were liquidated today.

    Equity and international funds are taxed under the equity regime; debt and
    everything else fall to slab rate, which this cannot know — so non-equity
    gains are reported untaxed and flagged for the user.
    """
    eq_lt = sum(p.long_term_gain for p in positions
                if p.asset_class in ("equity", "international"))
    eq_st = sum(p.short_term_gain for p in positions
                if p.asset_class in ("equity", "international"))
    other_lt = sum(p.long_term_gain for p in positions
                   if p.asset_class not in ("equity", "international"))
    other_st = sum(p.short_term_gain for p in positions
                   if p.asset_class not in ("equity", "international"))

    taxable_lt = max(0.0, eq_lt - config.EQUITY_LTCG_EXEMPTION)
    return {
        "equity_ltcg": eq_lt,
        "equity_stcg": eq_st,
        "nonequity_ltcg": other_lt,
        "nonequity_stcg": other_st,
        "ltcg_exemption_used": min(max(eq_lt, 0.0), config.EQUITY_LTCG_EXEMPTION),
        "ltcg_exemption_left": max(0.0, config.EQUITY_LTCG_EXEMPTION - max(eq_lt, 0.0)),
        "estimated_equity_tax": taxable_lt * config.EQUITY_LTCG_RATE
        + max(0.0, eq_st) * config.EQUITY_STCG_RATE,
    }


# --- Assembled report --------------------------------------------------------


def build_report(p: Portfolio, fund_holdings: list | None = None) -> dict:
    """The single structured fact-set handed to the advisor.

    `fund_holdings` is an optional list of `lookthrough.FundHoldings`. When
    supplied, the report gains stock-level look-through and pairwise fund
    overlap. It requires AMC disclosure files, so it stays optional rather
    than degrading the whole report when absent.
    """
    rate, covered, excluded = portfolio_xirr(p)
    positions = tax_positions(p)

    # Which holdings the tax figures could actually assess. Derived from the
    # same predicate `tax_positions` uses, not a second guess at it — two
    # conditions that must agree are two chances to disagree.
    # Both as sums over the same values, never one as `total - other`. The
    # subtraction reads fine and diverged by ₹1 across a database round-trip:
    # stored values are NUMERIC(18,4), and a difference of sums accumulates
    # rounding differently from a sum of the complement. The parity suite
    # caught it, which is precisely what it is for.
    tax_covered = sum(h.value for h in p.holdings if _has_tax_lots(h))
    tax_excluded = sum(h.value for h in p.holdings if not _has_tax_lots(h))

    per_holding = []
    for h in sorted(p.holdings, key=lambda x: -x.value):
        r = holding_xirr(h, p.as_of)
        basis, pnl = h.cost_basis, h.unrealised_pnl
        per_holding.append({
            "name": h.name,
            "kind": h.kind.value,
            "asset_class": h.asset_class.value,
            "value": round(h.value, 2),
            "value_inr": inr(h.value),
            # null means the cost basis is unknown (demat snapshot with no
            # purchase history), NOT that the position cost nothing.
            "invested": round(basis, 2) if basis is not None else None,
            "invested_inr": inr(basis),
            "unrealised_pnl": round(pnl, 2) if pnl is not None else None,
            "unrealised_pnl_inr": inr(pnl),
            "pct_of_portfolio": round(100.0 * h.value / p.total_value, 2)
            if p.total_value else 0.0,
            "xirr_pct": round(r * 100, 2) if r is not None else None,
            "has_history": h.has_transaction_history,
            # Lets callers join on the scheme rather than on a display name.
            "amfi_code": h.amfi_code,
        })

    report: dict = {
        "as_of": p.as_of.isoformat(),
        "investor": p.investor_name,
        "totals": {
            "value": round(p.total_value, 2),
            "value_inr": inr(p.total_value),
            "invested": round(p.total_invested, 2),
            "invested_inr": inr(p.total_invested),
            "unrealised_pnl": round(p.unrealised_pnl, 2),
            "unrealised_pnl_inr": inr(p.unrealised_pnl),
            # P&L and return cover only the value with a known cost basis.
            # Anything in `value_without_cost_basis` is excluded from both.
            "value_with_known_cost": round(p.value_with_known_cost, 2),
            "value_with_known_cost_inr": inr(p.value_with_known_cost),
            "value_without_cost_basis": round(p.value_without_cost_basis, 2),
            "value_without_cost_basis_inr": inr(p.value_without_cost_basis),
            "absolute_return_pct": round(
                100.0 * p.unrealised_pnl / p.total_invested, 2
            ) if p.total_invested else None,
            "portfolio_xirr_pct": round(rate * 100, 2) if rate is not None else None,
            "xirr_covers_value": round(covered, 2),
            "xirr_covers_value_inr": inr(covered),
            "xirr_excludes_value": round(excluded, 2),
            "xirr_excludes_value_inr": inr(excluded),
        },
        "allocation": [
            {
                "asset_class": d.asset_class,
                "value": round(d.value, 2),
                "value_inr": inr(d.value),
                "actual_pct": round(d.actual_pct, 2),
                "target_pct": round(d.target_pct, 2),
                "drift_pp": round(d.drift_pp, 2),
                "breached_band": d.breached,
                "rebalance_amount": round(d.rebalance_amount, 2),
                "rebalance_amount_inr": inr(d.rebalance_amount),
            }
            for d in allocation_drift(p)
        ],
        "concentration": [
            {"name": n, "value": round(v, 2), "value_inr": inr(v),
             "pct": round(pct, 2)}
            for n, v, pct in concentration(p)
        ],
        "holdings": per_holding,
        "tax": {
            # What these figures could and could not assess.
            #
            # `tax_positions` skips any holding with no transactions, because a
            # gain has no long/short split without lot dates. That is right.
            # Reporting the buckets as though they covered the whole book is
            # not: a demat holding contributes nothing, and the reader sees a
            # smaller tax bill rather than an incomplete one. It shipped once
            # already — DESIGN_RULES.md, "tax reported as ₹0 on demat holdings, read
            # as tax-free rather than unknown".
            "covers_value": round(tax_covered, 2),
            "covers_value_inr": inr(tax_covered),
            "excludes_value": round(tax_excluded, 2),
            "excludes_value_inr": inr(tax_excluded),
            # The rules the estimate assumed. Every tax figure needs a "verify
            # against current law" note; the note is not actionable unless the
            # reader can see which law, and these change every Finance Act.
            "basis": {
                "finance_act": config.TAX_RULES_AS_OF,
                "equity_ltcg_rate_pct": config.EQUITY_LTCG_RATE * 100,
                "equity_stcg_rate_pct": config.EQUITY_STCG_RATE * 100,
                "equity_ltcg_exemption": config.EQUITY_LTCG_EXEMPTION,
                "equity_ltcg_exemption_inr": inr(config.EQUITY_LTCG_EXEMPTION),
                "equity_ltcg_months": config.EQUITY_LTCG_MONTHS,
                "nonequity_ltcg_months": config.NONEQUITY_LTCG_MONTHS,
            },
            "summary": {k: round(v, 2) for k, v in tax_summary(positions).items()},
            # Pre-formatted mirror so the model never groups digits itself.
            "summary_inr": {f"{k}_inr": inr(v)
                            for k, v in tax_summary(positions).items()},
            "approaching_long_term": [
                {
                    "holding": pos.holding,
                    "lot_date": d.isoformat(),
                    "days_to_long_term": int(days),
                    "unrealised_gain": round(gain, 2),
                    "unrealised_gain_inr": inr(gain),
                }
                for pos in positions
                for d, days, gain in pos.lots_pending_long_term
            ],
        },
        "warnings": p.warnings,
    }

    if fund_holdings:
        from . import config as _config
        from . import lookthrough

        report["look_through"] = lookthrough.look_through(p, fund_holdings)
        report["fund_overlap"] = lookthrough.overlap_matrix(
            p, fund_holdings, threshold=_config.OVERLAP_FLAG_PCT
        )

    return report
