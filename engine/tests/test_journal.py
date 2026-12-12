"""Slices 0.7 and 0.8 — the decision journal.

Specified in docs/11-policy-decisions.md §3.

This is the core product bet. Everything else in NewFin is computable
retroactively: a CAS uploaded in month eight reconstructs years of *what* you
did. **Why** you did it exists only in your head, and only until you forget.

Two properties carry the design, and both are asserted here:

  Context is captured at decision time.  Market position, allocation state and
  idle cash are recorded when the entry is written, never backfilled. A
  retrospective reason is reconstructed and self-flattering, which defeats the
  entire purpose.

  An empty rationale is accepted and preserved.  A user who declines to say why
  is data — `WHY: not recorded` is a truthful entry, and a fabricated one is
  worse than a blank.
"""

from __future__ import annotations

import json
from datetime import date

import pytest

from newfin.journal import (
    Decision,
    DecisionKind,
    JournalError,
    append,
    load_all,
    outcome_for,
    record_outcome,
)
from newfin.models import AssetClass, Holding, HoldingKind, Portfolio


@pytest.fixture()
def path(tmp_path):
    return tmp_path / "journal.jsonl"


@pytest.fixture()
def portfolio() -> Portfolio:
    return Portfolio(
        as_of=date(2026, 7, 27),
        holdings=[
            Holding(name="Parag Parikh Flexi Cap Direct Growth",
                    kind=HoldingKind.MUTUAL_FUND,
                    asset_class=AssetClass.EQUITY, value=2_000_000),
            Holding(name="HDFC Corporate Bond Direct Growth",
                    kind=HoldingKind.MUTUAL_FUND,
                    asset_class=AssetClass.DEBT, value=441_595),
        ],
    )


def _decision(**kw) -> Decision:
    base = dict(
        kind=DecisionKind.TRADE,
        decided_on=date(2024, 11, 8),
        summary="Bought Motilal Nasdaq 100 FOF, ₹1,80,000 lumpsum",
        rationale="Wanted US tech exposure. Market looked stable.",
    )
    base.update(kw)
    return Decision(**base)


# --------------------------------------------------------------------------
# Capture
# --------------------------------------------------------------------------

def test_append_writes_and_reads_back(path, portfolio) -> None:
    entry = append(_decision(), path, portfolio=portfolio)
    loaded = load_all(path)

    assert len(loaded) == 1
    assert loaded[0].summary == entry.summary
    assert loaded[0].rationale == entry.rationale


def test_context_is_captured_at_write_time(path, portfolio) -> None:
    """The field that cannot be backfilled."""
    entry = append(_decision(decided_on=date.today()), path, portfolio=portfolio)

    assert entry.context["total_value"] == pytest.approx(2_441_595)
    assert entry.context["allocation_pct"]["equity"] == pytest.approx(81.9, abs=0.1)
    assert entry.context["captured_at"], "context must record when it was taken"


def test_context_is_empty_when_no_portfolio_is_available(path) -> None:
    """Honest absence beats a fabricated snapshot."""
    entry = append(_decision(), path, portfolio=None)
    assert entry.context == {}


def test_a_backdated_decision_gets_no_snapshot(path, portfolio) -> None:
    """Found while exercising slice 0.7 by hand.

    A decision dated November 2024 recorded today would otherwise be stamped
    with *today's* allocation and displayed as "at the time" — manufacturing
    precisely the false retrospective this journal exists to prevent.
    """
    entry = append(_decision(decided_on=date(2024, 11, 8)), path, portfolio=portfolio)

    assert entry.context["contemporaneous"] is False
    assert "allocation_pct" not in entry.context
    assert "no snapshot" in entry.context["note"]


def test_a_decision_recorded_promptly_does_get_a_snapshot(path, portfolio) -> None:
    from datetime import timedelta

    entry = append(_decision(decided_on=date.today() - timedelta(days=2)),
                   path, portfolio=portfolio)
    assert entry.context["contemporaneous"] is True
    assert entry.context["allocation_pct"]


def test_an_empty_rationale_is_accepted_and_preserved(path, portfolio) -> None:
    """A blank WHY is data. It records that you declined to say."""
    append(_decision(rationale=""), path, portfolio=portfolio)
    assert load_all(path)[0].rationale == ""


def test_entries_are_append_only(path, portfolio) -> None:
    append(_decision(summary="First"), path, portfolio=portfolio)
    append(_decision(summary="Second"), path, portfolio=portfolio)

    loaded = load_all(path)
    assert [d.summary for d in loaded] == ["First", "Second"]

    # Every line is independently parseable — a corrupt tail cannot destroy
    # the history before it.
    lines = path.read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 2
    for line in lines:
        json.loads(line)


def test_ids_are_unique_and_stable(path, portfolio) -> None:
    a = append(_decision(summary="A"), path, portfolio=portfolio)
    b = append(_decision(summary="B"), path, portfolio=portfolio)
    assert a.id != b.id
    assert load_all(path)[0].id == a.id


def test_rupee_sign_survives_the_round_trip(path, portfolio) -> None:
    """json.dumps defaults to ensure_ascii=True, which leaks \\u20b9."""
    append(_decision(summary="Bought ₹1,80,000 of something"), path,
           portfolio=portfolio)
    assert "₹" in path.read_text(encoding="utf-8")
    assert "\\u20b9" not in path.read_text(encoding="utf-8")


def test_a_summary_is_required(path, portfolio) -> None:
    with pytest.raises(JournalError, match="summary"):
        append(_decision(summary="   "), path, portfolio=portfolio)


def test_every_kind_round_trips(path, portfolio) -> None:
    for kind in DecisionKind:
        append(_decision(kind=kind, summary=f"entry {kind.value}"), path,
               portfolio=portfolio)
    assert {d.kind for d in load_all(path)} == set(DecisionKind)


# --------------------------------------------------------------------------
# Reading it back
# --------------------------------------------------------------------------

def test_load_all_on_a_missing_file_is_empty_not_an_error(path) -> None:
    assert load_all(path) == []


def test_a_corrupt_line_does_not_destroy_the_history(path, portfolio) -> None:
    append(_decision(summary="Good one"), path, portfolio=portfolio)
    with path.open("a", encoding="utf-8") as fh:
        fh.write("{not json\n")
    append(_decision(summary="Also good"), path, portfolio=portfolio)

    loaded = load_all(path)
    assert [d.summary for d in loaded] == ["Good one", "Also good"]


# --------------------------------------------------------------------------
# Outcomes — written later, never at decision time
# --------------------------------------------------------------------------

def test_outcome_is_absent_at_capture(path, portfolio) -> None:
    entry = append(_decision(), path, portfolio=portfolio)
    assert entry.outcome is None
    assert outcome_for(entry.id, path) is None


def test_recording_an_outcome_appends_rather_than_edits(path, portfolio) -> None:
    entry = append(_decision(), path, portfolio=portfolio)
    record_outcome(entry.id, {"xirr_pct": -6.05, "read": "Entry point was poor."},
                   path)

    # The original line is untouched; the outcome is a new record.
    lines = path.read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 2
    assert json.loads(lines[0])["outcome"] is None

    resolved = load_all(path)[0]
    assert resolved.outcome["xirr_pct"] == -6.05


def test_the_latest_outcome_wins(path, portfolio) -> None:
    entry = append(_decision(), path, portfolio=portfolio)
    record_outcome(entry.id, {"xirr_pct": -6.05}, path)
    record_outcome(entry.id, {"xirr_pct": 2.10}, path)
    assert load_all(path)[0].outcome["xirr_pct"] == 2.10


def test_an_outcome_for_an_unknown_decision_is_rejected(path, portfolio) -> None:
    append(_decision(), path, portfolio=portfolio)
    with pytest.raises(JournalError, match="unknown decision"):
        record_outcome("no-such-id", {"xirr_pct": 1.0}, path)
