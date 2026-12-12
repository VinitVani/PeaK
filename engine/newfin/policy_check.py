"""Evaluate a policy against a portfolio.

Specified in docs/11-policy-decisions.md §7. Pure functions over in-memory
objects — no I/O, no model, no database. A breach is arithmetic, and it has to
stay that way: docs/12 §6 forbids a language model anywhere in a detection
path, and a policy breach is the `policy` detector class.

The design question this module answers is whether rules a person actually
writes can be checked by code. The answer is partly. Sleeve conformance,
concentration, plan type and liquidity are arithmetic. "Don't chase last
year's winner" is not.

Rather than pretend otherwise, an uncheckable rule returns MANUAL — reported
as unevaluated, never as satisfied. Silently passing an unenforceable rule
would make the policy look healthier than it is, which is the one thing a
conformance report must not do.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import Enum

from .models import Portfolio
from .policy import LiquidityCommitment, Policy

#: Same detection the behaviour module uses for plan-type drag.
_REGULAR_RE = re.compile(r"\bregular\b", re.I)

#: Asset classes reachable without selling equity. A liquidity commitment met
#: only by liquidating the equity sleeve is not met — it is a plan to realise
#: gains at whatever the market happens to be doing that month.
_LIQUID_CLASSES = {"debt", "cash"}


class Verdict(str, Enum):
    PASS = "pass"
    BREACH = "breach"
    #: The rule has no machine-checkable form. Never treated as passing.
    MANUAL = "manual"


@dataclass
class SleeveVerdict:
    asset_class: str
    target_pct: float
    band_pp: float
    actual_pct: float
    actual_value: float
    #: Signed points outside the band; 0.0 when inside. Negative means below
    #: the floor, positive above the ceiling.
    breach_pp: float
    #: Rupees to add (positive) or remove (negative) to land on target.
    rupees_to_fix: float
    verdict: Verdict


@dataclass
class RuleVerdict:
    rule_id: str
    text: str
    rationale: str
    verdict: Verdict
    detail: str = ""
    #: Units depend on the check — percentage points for a cap, rupees for a
    #: value breach. Read alongside `detail`, never alone.
    breach_magnitude: float | None = None
    rupee_impact: float | None = None


@dataclass
class LiquidityVerdict:
    amount: float
    by_date: object
    note: str
    available: float
    shortfall: float
    verdict: Verdict


@dataclass
class PolicyCheckResult:
    policy_version: int
    sleeves: list[SleeveVerdict] = field(default_factory=list)
    rules: list[RuleVerdict] = field(default_factory=list)

    @property
    def breaches(self) -> int:
        return sum(1 for s in self.sleeves if s.verdict is Verdict.BREACH) + sum(
            1 for r in self.rules if r.verdict is Verdict.BREACH
        )

    @property
    def manual_count(self) -> int:
        """How much of the policy could not be checked. Always reported —
        coverage is part of the answer (docs/00 §3)."""
        return sum(1 for r in self.rules if r.verdict is Verdict.MANUAL)

    @property
    def ok(self) -> bool:
        """True when nothing breached. Unevaluated rules do not count as
        breaches, but `manual_count` must be shown alongside this."""
        return self.breaches == 0


# --------------------------------------------------------------------------
# Sleeves
# --------------------------------------------------------------------------

def _sleeve_verdict(sleeve, actual_value: float, total: float) -> SleeveVerdict:
    actual_pct = (actual_value / total * 100) if total else 0.0
    breach_pp = sleeve.breach(actual_pct)

    # Solve for the amount x that puts this sleeve exactly on target once
    # added to both the sleeve and the book:
    #   (value + x) / (total + x) = target/100
    target = sleeve.target_pct / 100
    rupees_to_fix = (
        (target * total - actual_value) / (1 - target) if target < 1 else 0.0
    )

    return SleeveVerdict(
        asset_class=sleeve.asset_class,
        target_pct=sleeve.target_pct,
        band_pp=sleeve.band_pp,
        actual_pct=actual_pct,
        actual_value=actual_value,
        breach_pp=breach_pp,
        rupees_to_fix=rupees_to_fix,
        verdict=Verdict.BREACH if breach_pp else Verdict.PASS,
    )


# --------------------------------------------------------------------------
# Rule checks
# --------------------------------------------------------------------------

def _check_no_plan_type(check, portfolio, rule) -> RuleVerdict:
    if check.get("plan", "regular").lower() != "regular":
        return _manual(rule, f"unsupported plan type {check.get('plan')!r}")

    offenders = [h for h in portfolio.holdings if _REGULAR_RE.search(h.name)]
    if not offenders:
        return RuleVerdict(rule.id, rule.text, rule.rationale, Verdict.PASS,
                           detail="No Regular-plan holdings.")

    value = sum(h.value for h in offenders)
    names = ", ".join(h.name for h in offenders)
    return RuleVerdict(
        rule.id, rule.text, rule.rationale, Verdict.BREACH,
        detail=names, rupee_impact=value,
    )


def _check_max_holding_pct(check, portfolio, rule) -> RuleVerdict:
    limit = float(check["max_pct"])
    total = portfolio.total_value
    if not total:
        return _manual(rule, "portfolio has no value")

    largest = max(portfolio.holdings, key=lambda h: h.value, default=None)
    if largest is None:
        return _manual(rule, "portfolio has no holdings")

    pct = largest.value / total * 100
    if pct <= limit:
        return RuleVerdict(rule.id, rule.text, rule.rationale, Verdict.PASS,
                           detail=f"Largest holding is {pct:.2f}%.")
    return RuleVerdict(
        rule.id, rule.text, rule.rationale, Verdict.BREACH,
        detail=f"{largest.name} is {pct:.2f}% of the book.",
        breach_magnitude=pct - limit,
        rupee_impact=largest.value - (limit / 100 * total),
    )


def _check_sleeve_max_pct(check, portfolio, rule) -> RuleVerdict:
    asset_class = check["asset_class"]
    limit = float(check["max_pct"])
    total = portfolio.total_value
    if not total:
        return _manual(rule, "portfolio has no value")

    value = sum(h.value for h in portfolio.holdings
                if h.asset_class.value == asset_class)
    pct = value / total * 100
    if pct <= limit:
        return RuleVerdict(rule.id, rule.text, rule.rationale, Verdict.PASS,
                           detail=f"{asset_class} is {pct:.2f}%.")
    return RuleVerdict(
        rule.id, rule.text, rule.rationale, Verdict.BREACH,
        detail=f"{asset_class} is {pct:.2f}%, above the {limit:.0f}% ceiling.",
        breach_magnitude=pct - limit,
        rupee_impact=value - (limit / 100 * total),
    )


_CHECKS = {
    "no_plan_type": _check_no_plan_type,
    "max_holding_pct": _check_max_holding_pct,
    "sleeve_max_pct": _check_sleeve_max_pct,
}


def _manual(rule, why: str) -> RuleVerdict:
    return RuleVerdict(
        rule.id, rule.text, rule.rationale, Verdict.MANUAL,
        detail=f"Not checked automatically — {why}.",
    )


def _rule_verdict(rule, portfolio: Portfolio) -> RuleVerdict:
    if not rule.check:
        return _manual(rule, "this rule is judgement, not arithmetic")

    kind = rule.check.get("kind")
    handler = _CHECKS.get(kind)
    if handler is None:
        return _manual(rule, f"unknown check kind {kind!r}")

    try:
        return handler(rule.check, portfolio, rule)
    except (KeyError, TypeError, ValueError) as exc:
        # A malformed check must not take down the whole report — the rest of
        # the policy is still worth evaluating.
        return _manual(rule, f"check is malformed ({exc})")


# --------------------------------------------------------------------------
# Entry points
# --------------------------------------------------------------------------

def policy_check(policy: Policy, portfolio: Portfolio) -> PolicyCheckResult:
    """Evaluate every sleeve and rule. Deterministic; no model involved."""
    total = portfolio.total_value
    # by_asset_class is a method, not a property — unlike total_value.
    by_class = {k.value: v for k, v in portfolio.by_asset_class().items()}

    return PolicyCheckResult(
        policy_version=policy.version,
        sleeves=[
            _sleeve_verdict(s, by_class.get(s.asset_class, 0.0), total)
            for s in policy.allocation
        ],
        rules=[_rule_verdict(r, portfolio) for r in policy.rules],
    )


def liquidity_check(
    commitments: list[LiquidityCommitment], portfolio: Portfolio
) -> list[LiquidityVerdict]:
    """Can each commitment be met without selling equity?

    Deliberately conservative: only debt and cash count. Meeting a dated
    commitment by liquidating equity is not meeting it — it is a plan to
    realise gains at whatever the market is doing that month, which is the
    risk the commitment exists to avoid.
    """
    available = sum(
        h.value for h in portfolio.holdings if h.asset_class.value in _LIQUID_CLASSES
    )

    results = []
    for commitment in commitments:
        shortfall = max(0.0, commitment.amount - available)
        results.append(
            LiquidityVerdict(
                amount=commitment.amount,
                by_date=commitment.by_date,
                note=commitment.note,
                available=available,
                shortfall=shortfall,
                verdict=Verdict.BREACH if shortfall > 0 else Verdict.PASS,
            )
        )
    return results
