"""Slice 0.5 — the Investment Policy as a versioned, human-editable file.

Specified in docs/11-policy-decisions.md §2. The behaviours asserted here are
the ones that make a policy a policy rather than a settings screen:

  - Every rule carries the date it was set and the reason it was set.
    A rule without its reason becomes cargo cult within a year, and cannot be
    defended when a bull market makes breaking it attractive.
  - Versions are append-only. The edit history is the behavioural evidence —
    a small-cap ceiling raised right after small-caps ran 40% is exactly the
    finding the product exists to surface, and editing in place destroys it.
  - Targets are never derived from current holdings, which would make any
    allocation self-justifying.
"""

from __future__ import annotations

from datetime import date

import pytest

from newfin.policy import (
    LiquidityCommitment,
    PolicyError,
    Rule,
    Sleeve,
    current_policy,
    default_policy,
    list_versions,
    load_policy,
    save_new_version,
)


@pytest.fixture()
def store(tmp_path):
    return tmp_path / "policy"


# --------------------------------------------------------------------------
# Structure
# --------------------------------------------------------------------------

def test_default_policy_has_every_section() -> None:
    p = default_policy()
    assert p.version == 1
    assert p.purpose
    assert p.horizon_note
    assert p.allocation, "a policy with no allocation has nothing to measure"
    assert p.rules, "a policy with no rules cannot disagree with you"
    assert p.review_cadence == "quarterly"


def test_default_allocation_sums_to_100() -> None:
    assert sum(s.target_pct for s in default_policy().allocation) == pytest.approx(100.0)


def test_default_rules_all_carry_a_date_and_a_reason() -> None:
    for rule in default_policy().rules:
        assert rule.rationale.strip(), f"rule {rule.id!r} has no rationale"
        assert isinstance(rule.set_on, date)


# --------------------------------------------------------------------------
# Validation
# --------------------------------------------------------------------------

def test_allocation_must_sum_to_100() -> None:
    p = default_policy()
    p.allocation = [Sleeve("equity", 65.0, 5.0), Sleeve("debt", 20.0, 5.0)]
    with pytest.raises(PolicyError, match="sum to 100"):
        p.validate()


def test_a_rule_without_a_rationale_is_rejected() -> None:
    p = default_policy()
    p.rules = [Rule(id="r1", text="No small caps.", rationale="", set_on=date(2026, 7, 14))]
    with pytest.raises(PolicyError, match="rationale"):
        p.validate()


def test_a_band_must_be_positive() -> None:
    p = default_policy()
    p.allocation = [Sleeve("equity", 100.0, 0.0)]
    with pytest.raises(PolicyError, match="band"):
        p.validate()


def test_duplicate_sleeves_are_rejected() -> None:
    p = default_policy()
    p.allocation = [Sleeve("equity", 50.0, 5.0), Sleeve("equity", 50.0, 5.0)]
    with pytest.raises(PolicyError, match="duplicate"):
        p.validate()


def test_proposed_by_must_be_user_or_mira() -> None:
    p = default_policy()
    p.rules = [Rule("r1", "No X.", "Because Y.", date(2026, 7, 14), proposed_by="nobody")]
    with pytest.raises(PolicyError, match="proposed_by"):
        p.validate()


# --------------------------------------------------------------------------
# Round trip
# --------------------------------------------------------------------------

def test_round_trip_preserves_everything(store) -> None:
    original = default_policy()
    original.liquidity = [
        LiquidityCommitment(1_500_000.0, date(2028, 3, 31), "House deposit")
    ]
    path = save_new_version(original, store)
    loaded = load_policy(path)

    assert loaded == original, "a policy must survive a write/read cycle unchanged"


def test_written_file_is_human_readable_yaml(store) -> None:
    path = save_new_version(default_policy(), store)
    text = path.read_text(encoding="utf-8")

    # A policy nobody can read governs nothing.
    assert "purpose:" in text
    assert "rationale:" in text
    assert text.lstrip().startswith("#"), "the file should open with a comment header"


# --------------------------------------------------------------------------
# Versioning — append-only
# --------------------------------------------------------------------------

def test_versions_are_append_only(store) -> None:
    v1 = default_policy()
    save_new_version(v1, store)

    v2 = default_policy()
    v2.allocation = [
        Sleeve("equity", 70.0, 5.0), Sleeve("debt", 20.0, 5.0),
        Sleeve("gold", 5.0, 2.0), Sleeve("international", 5.0, 2.0),
    ]
    v2.change_note = "Raised the equity target to 70%."
    save_new_version(v2, store)

    assert list_versions(store) == [1, 2]

    # The point of the whole exercise: v1 still says what it said.
    reloaded_v1 = load_policy(store / "v1.yaml")
    assert reloaded_v1.allocation[0].target_pct == 65.0
    assert current_policy(store).version == 2


def test_saving_assigns_the_next_version_number(store) -> None:
    save_new_version(default_policy(), store)
    revised = default_policy()
    revised.change_note = "Reworded the purpose."
    second = save_new_version(revised, store)
    assert load_policy(second).version == 2


def test_a_new_version_requires_a_change_note(store) -> None:
    save_new_version(default_policy(), store)
    p = default_policy()
    p.change_note = ""
    with pytest.raises(PolicyError, match="change_note"):
        save_new_version(p, store)


def test_the_first_version_needs_no_change_note(store) -> None:
    p = default_policy()
    p.change_note = ""
    save_new_version(p, store)  # must not raise


def test_current_policy_is_none_when_nothing_exists(store) -> None:
    assert current_policy(store) is None


# --------------------------------------------------------------------------
# The rule that protects the product's integrity
# --------------------------------------------------------------------------

def test_defaults_are_not_derived_from_any_portfolio() -> None:
    """docs/11 §2.6 — deriving targets from present holdings makes any
    allocation self-justifying, so `default_policy` takes no portfolio."""
    import inspect

    assert not inspect.signature(default_policy).parameters, (
        "default_policy() must not accept a portfolio. A policy derived from "
        "current holdings can never report a breach."
    )
