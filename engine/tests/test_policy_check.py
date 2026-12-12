"""Slice 0.6 — evaluating a policy against a real portfolio.

Specified in docs/11-policy-decisions.md §7 (`policy_check`, `liquidity_check`).

The slice exists to answer one product question: **is rule evaluation
mechanical, or does it need judgement?** If most rules a person writes cannot
be checked by code, then docs/11's premise — that Mira reports breaches of
rules you wrote — is wrong, and the design needs rethinking before Stage 4
builds 22 days of UI on it.

The honest answer is captured in the `MANUAL` verdict: a rule with no `check`
is reported as unevaluated, never as passing. Silently passing an unenforceable
rule would make the policy look healthier than it is, which is the one thing a
conformance report must not do.
"""

from __future__ import annotations

from datetime import date

import pytest

from newfin.models import AssetClass, Holding, HoldingKind, Portfolio
from newfin.policy import LiquidityCommitment, Rule, Sleeve, default_policy
from newfin.policy_check import Verdict, liquidity_check, policy_check


def _holding(name, value, asset_class, kind=HoldingKind.MUTUAL_FUND):
    return Holding(name=name, kind=kind, asset_class=asset_class, value=value)


@pytest.fixture()
def portfolio() -> Portfolio:
    """Deliberately out of policy: equity heavy, debt starved.

    Mirrors the worked example in docs/11 — 79.84% equity against a 65%
    target, 10.98% debt against 25%.
    """
    return Portfolio(
        as_of=date(2026, 7, 27),
        holdings=[
            _holding("Parag Parikh Flexi Cap Direct Growth", 2_000_000, AssetClass.EQUITY),
            _holding("UTI Nifty 50 Index Direct Growth", 1_210_000, AssetClass.EQUITY),
            _holding("HDFC Corporate Bond Direct Growth", 441_595, AssetClass.DEBT),
            _holding("Nippon Gold BeES", 183_400, AssetClass.GOLD),
            _holding("Motilal Nasdaq 100 FOF Direct", 143_500, AssetClass.INTERNATIONAL),
        ],
    )


# --------------------------------------------------------------------------
# Sleeve conformance
# --------------------------------------------------------------------------

def test_reports_a_breach_with_its_magnitude(portfolio) -> None:
    result = policy_check(default_policy(), portfolio)
    equity = next(s for s in result.sleeves if s.asset_class == "equity")

    assert equity.verdict is Verdict.BREACH
    # 3,210,000 of 3,978,495. Hand-verified — see VERIFIED.md 2026-07-29.
    assert equity.actual_pct == pytest.approx(80.6838, abs=0.001)
    # Measured from the ceiling (65 + 5), not the target: 80.6838 - 70.
    assert equity.breach_pp == pytest.approx(10.6838, abs=0.001)
    assert equity.rupees_to_fix < 0, "an overweight sleeve needs money taken out"


def test_a_sleeve_inside_its_band_passes(portfolio) -> None:
    policy = default_policy()
    policy.allocation = [
        Sleeve("equity", 80.0, 5.0), Sleeve("debt", 11.0, 5.0),
        Sleeve("gold", 5.0, 2.0), Sleeve("international", 4.0, 2.0),
    ]
    result = policy_check(policy, portfolio)
    assert all(s.verdict is Verdict.PASS for s in result.sleeves)
    assert result.ok


def test_breach_is_measured_from_the_band_not_the_target(portfolio) -> None:
    """A sleeve 3pp from target with a ±5pp band is not a breach.

    Measuring from the target would make every portfolio permanently in
    breach, and a conformance report that always says "breach" says nothing.
    """
    policy = default_policy()
    policy.allocation = [
        Sleeve("equity", 77.0, 5.0), Sleeve("debt", 14.0, 5.0),
        Sleeve("gold", 5.0, 2.0), Sleeve("international", 4.0, 2.0),
    ]
    equity = next(s for s in policy_check(policy, portfolio).sleeves
                  if s.asset_class == "equity")
    assert equity.verdict is Verdict.PASS
    assert equity.breach_pp == 0.0


def test_rupees_to_fix_would_actually_fix_it(portfolio) -> None:
    """The stated amount must land the sleeve on target, not merely inside."""
    result = policy_check(default_policy(), portfolio)
    debt = next(s for s in result.sleeves if s.asset_class == "debt")

    total = portfolio.total_value
    new_debt_value = debt.actual_value + debt.rupees_to_fix
    assert (new_debt_value / (total + debt.rupees_to_fix)) * 100 == pytest.approx(25.0, abs=0.01)


# --------------------------------------------------------------------------
# Rules
# --------------------------------------------------------------------------

def test_a_rule_without_a_check_is_manual_never_passing(portfolio) -> None:
    policy = default_policy()
    policy.rules = [Rule("r1", "Don't chase last year's winner.",
                         "I have done it four times.", date(2026, 7, 14))]
    verdicts = policy_check(policy, portfolio).rules

    assert verdicts[0].verdict is Verdict.MANUAL
    assert verdicts[0].verdict is not Verdict.PASS, (
        "an unenforceable rule must never be reported as satisfied — that would "
        "make the policy look healthier than it is"
    )


def test_regular_plan_rule_detects_a_regular_holding(portfolio) -> None:
    portfolio.holdings.append(
        _holding("Axis Bluechip Regular Growth", 214_000, AssetClass.EQUITY)
    )
    result = policy_check(default_policy(), portfolio)
    rule = next(r for r in result.rules if r.rule_id == "direct-plans-only")

    assert rule.verdict is Verdict.BREACH
    assert "Axis Bluechip Regular Growth" in rule.detail
    assert rule.rupee_impact == pytest.approx(214_000, abs=1)


def test_regular_plan_rule_passes_on_an_all_direct_book(portfolio) -> None:
    rule = next(r for r in policy_check(default_policy(), portfolio).rules
                if r.rule_id == "direct-plans-only")
    assert rule.verdict is Verdict.PASS


def test_max_holding_rule(portfolio) -> None:
    policy = default_policy()
    policy.rules = [Rule("cap", "No single holding above 15%.",
                         "Concentration I would not choose deliberately.",
                         date(2026, 7, 14),
                         check={"kind": "max_holding_pct", "max_pct": 15.0})]
    rule = policy_check(policy, portfolio).rules[0]

    assert rule.verdict is Verdict.BREACH
    # Parag Parikh is 2,000,000 of 3,978,495 -> 50.27%
    assert rule.detail.startswith("Parag Parikh")
    assert rule.breach_magnitude == pytest.approx(50.27 - 15.0, abs=0.05)


def test_sub_sleeve_rule(portfolio) -> None:
    policy = default_policy()
    policy.rules = [Rule("intl", "International below 10% of the book.",
                         "I don't want currency risk to dominate.",
                         date(2026, 7, 14),
                         check={"kind": "sleeve_max_pct",
                                "asset_class": "international", "max_pct": 10.0})]
    assert policy_check(policy, portfolio).rules[0].verdict is Verdict.PASS


def test_an_unknown_check_kind_is_manual_not_a_crash(portfolio) -> None:
    policy = default_policy()
    policy.rules = [Rule("x", "Something.", "Because.", date(2026, 7, 14),
                         check={"kind": "not_a_real_check"})]
    verdict = policy_check(policy, portfolio).rules[0]
    assert verdict.verdict is Verdict.MANUAL
    assert "not_a_real_check" in verdict.detail


# --------------------------------------------------------------------------
# Liquidity
# --------------------------------------------------------------------------

def test_liquidity_shortfall_is_reported(portfolio) -> None:
    commitment = LiquidityCommitment(1_500_000, date(2028, 3, 31), "House deposit")
    result = liquidity_check([commitment], portfolio)[0]

    assert result.verdict is Verdict.BREACH
    # Only the debt sleeve counts as reachable without selling equity.
    assert result.available == pytest.approx(441_595, abs=1)
    assert result.shortfall == pytest.approx(1_058_405, abs=1)


def test_liquidity_met_when_debt_covers_it(portfolio) -> None:
    result = liquidity_check(
        [LiquidityCommitment(400_000, date(2028, 3, 31), "Buffer")], portfolio
    )[0]
    assert result.verdict is Verdict.PASS
    assert result.shortfall == 0.0


# --------------------------------------------------------------------------
# The report as a whole
# --------------------------------------------------------------------------

def test_result_carries_the_policy_version(portfolio) -> None:
    """A breach message must cite the version it was judged under.

    docs/11 §1.1 — Mira disagrees against a standard the user set, so the
    standard has to be identifiable.
    """
    policy = default_policy()
    policy.version = 4
    assert policy_check(policy, portfolio).policy_version == 4


def test_ok_is_false_when_anything_breaches(portfolio) -> None:
    assert policy_check(default_policy(), portfolio).ok is False


def test_manual_rules_alone_do_not_make_it_not_ok(portfolio) -> None:
    """A policy of only unenforceable rules is not "in breach" — but the
    report must still say how much it could not check."""
    policy = default_policy()
    policy.allocation = [
        Sleeve("equity", 80.0, 5.0), Sleeve("debt", 11.0, 5.0),
        Sleeve("gold", 5.0, 2.0), Sleeve("international", 4.0, 2.0),
    ]
    policy.rules = [Rule("r", "Be sensible.", "Because.", date(2026, 7, 14))]
    result = policy_check(policy, portfolio)

    assert result.ok
    assert result.manual_count == 1
