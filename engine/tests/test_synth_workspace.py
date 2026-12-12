"""The worked example must actually be worth reading.

`synth_workspace` exists so that a first-time user edits a filled-in policy
rather than a file of TODOs. That only helps if the sample demonstrates the
things that are hard to get right — so these tests assert on its *content*,
not merely that it wrote some files.
"""

from __future__ import annotations

import pytest

from newfin import agenda as agd
from newfin import journal as jrn
from newfin import policy as pol
from newfin import synth_workspace
from newfin.models import AssetClass
from newfin.policy_check import Verdict, liquidity_check, policy_check
from newfin.sample import build as build_portfolio


def test_build_writes_all_three_artefacts(tmp_path) -> None:
    paths = synth_workspace.build(tmp_path)
    assert (paths["policy"] / "v1.yaml").exists()
    assert (paths["policy"] / "v2.yaml").exists()
    assert paths["journal"].exists()
    assert paths["agenda"].exists()


def test_both_policy_versions_validate(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    for version in (1, 2):
        pol.load_policy(tmp_path / "policy" / f"v{version}.yaml").validate()


def test_v2_adds_rules_and_explains_why(tmp_path) -> None:
    """The feedback loop docs/11 §2.3 describes: the journal drove the change."""
    synth_workspace.build(tmp_path)
    v1 = pol.load_policy(tmp_path / "policy" / "v1.yaml")
    v2 = pol.load_policy(tmp_path / "policy" / "v2.yaml")

    assert len(v2.rules) > len(v1.rules)
    assert v2.change_note.strip(), "a version bump must say what changed"
    assert "journal" in v2.change_note.lower()


def test_every_sample_rule_carries_a_real_rationale(tmp_path) -> None:
    """No TODOs in the worked example — it is meant to be copied from."""
    synth_workspace.build(tmp_path)
    for rule in pol.load_policy(tmp_path / "policy" / "v2.yaml").rules:
        assert len(rule.rationale) > 40, f"{rule.id} has a thin rationale"
        assert "TODO" not in rule.rationale


def test_the_sample_includes_a_rule_mira_proposed(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    rules = pol.load_policy(tmp_path / "policy" / "v2.yaml").rules
    assert any(r.proposed_by == "mira" for r in rules)


def test_the_sample_includes_an_unenforceable_rule(tmp_path) -> None:
    """A rule with no `check` is legitimate and must be shown as such."""
    synth_workspace.build(tmp_path)
    rules = pol.load_policy(tmp_path / "policy" / "v2.yaml").rules
    assert any(r.check is None for r in rules)


# --------------------------------------------------------------------------
# It has to report real breaches against the demo portfolio
# --------------------------------------------------------------------------

def test_the_policy_reports_real_breaches_on_the_demo_portfolio(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    policy = pol.current_policy(tmp_path / "policy")
    result = policy_check(policy, build_portfolio())

    debt = next(s for s in result.sleeves if s.asset_class == "debt")
    assert debt.verdict is Verdict.BREACH, "the debt gap is the sample's whole story"

    concentration = next(r for r in result.rules
                         if r.rule_id == "no-single-holding-above-15")
    assert concentration.verdict is Verdict.BREACH
    assert "Nippon" in concentration.detail


def test_the_liquidity_commitment_is_genuinely_short(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    policy = pol.current_policy(tmp_path / "policy")
    result = liquidity_check(policy.liquidity, build_portfolio())[0]

    assert result.verdict is Verdict.BREACH
    assert result.shortfall > 1_000_000


def test_at_least_one_rule_passes(tmp_path) -> None:
    """A sample where everything is broken teaches nothing about a pass."""
    synth_workspace.build(tmp_path)
    result = policy_check(pol.current_policy(tmp_path / "policy"), build_portfolio())
    assert any(r.verdict is Verdict.PASS for r in result.rules)


def test_at_least_one_sleeve_is_within_its_band(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    result = policy_check(pol.current_policy(tmp_path / "policy"), build_portfolio())
    assert any(s.verdict is Verdict.PASS for s in result.sleeves)


# --------------------------------------------------------------------------
# Journal
# --------------------------------------------------------------------------

def test_the_journal_shows_a_blank_rationale(tmp_path) -> None:
    """`why: not recorded` is a legitimate entry and the sample must show one."""
    synth_workspace.build(tmp_path)
    entries = jrn.load_all(tmp_path / "journal" / "journal.jsonl")
    assert any(not e.rationale.strip() for e in entries)


def test_the_journal_records_declined_advice_with_mira_s_position(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    entries = jrn.load_all(tmp_path / "journal" / "journal.jsonl")

    declined = [e for e in entries if e.kind is jrn.DecisionKind.ADVICE_DECLINED]
    assert declined, "declined advice is where accountability runs both ways"
    assert declined[0].mira_position.strip()
    assert declined[0].outcome, "and it must be revisited like any other decision"


def test_the_sample_admits_mira_was_wrong_at_least_once(tmp_path) -> None:
    """An assistant that only scores the user is a scold — docs/11 §3.4."""
    synth_workspace.build(tmp_path)
    entries = jrn.load_all(tmp_path / "journal" / "journal.jsonl")
    reads = " ".join((e.outcome or {}).get("read", "") for e in entries).lower()
    assert "i was wrong" in reads or "you were right" in reads


def test_outcomes_are_attached_to_some_but_not_all(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    entries = jrn.load_all(tmp_path / "journal" / "journal.jsonl")
    assert any(e.outcome for e in entries)
    assert any(e.outcome is None for e in entries), (
        "recent decisions should still be unrevisited — a sample where "
        "everything has an outcome misrepresents how this works"
    )


def test_backdated_entries_carry_no_fabricated_context(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    for entry in jrn.load_all(tmp_path / "journal" / "journal.jsonl"):
        assert "allocation_pct" not in entry.context


# --------------------------------------------------------------------------
# Agenda
# --------------------------------------------------------------------------

def test_open_items_respect_the_cap(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    assert len(agd.open_items(tmp_path / "agenda" / "agenda.jsonl")) <= agd.MAX_OPEN


def test_the_agenda_shows_progress_on_something(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    items = agd.open_items(tmp_path / "agenda" / "agenda.jsonl")
    assert any(i.progress for i in items)


def test_the_agenda_shows_both_a_done_and_an_abandoned_item(tmp_path) -> None:
    """Abandoning is a first-class outcome, not a failure to finish."""
    synth_workspace.build(tmp_path)
    statuses = {i.status for i in agd.load_all(tmp_path / "agenda" / "agenda.jsonl")}
    assert agd.ItemStatus.DONE in statuses
    assert agd.ItemStatus.ABANDONED in statuses


def test_every_closed_item_says_why(tmp_path) -> None:
    synth_workspace.build(tmp_path)
    for item in agd.load_all(tmp_path / "agenda" / "agenda.jsonl"):
        if item.status in agd._CLOSED:
            assert item.close_reason.strip()


def test_the_demo_portfolio_is_unchanged_by_any_of_this(tmp_path) -> None:
    """The workspace is a sibling of the portfolio, never a mutation of it."""
    before = build_portfolio().total_value
    synth_workspace.build(tmp_path)
    assert build_portfolio().total_value == before
    assert build_portfolio().by_asset_class()[AssetClass.DEBT] == pytest.approx(441_595, abs=1)
