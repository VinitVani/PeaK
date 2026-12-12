"""Slice 0.9 — the standing agenda.

Specified in docs/11-policy-decisions.md §4.

Not a notification list. Agenda items are work in progress, often spanning
months, each with a why traced to the policy, a plan, progress, and a next step
carrying its cost.

Two constraints are enforced rather than encouraged, because both are the
difference between an agenda and a backlog:

  At most five open items.  Six is a backlog, and a backlog is ignored
  wholesale. A new item above the cap must displace one, which forces a real
  judgement about relative importance.

  Every item carries a rupee stake.  "Consider reviewing your allocation" is a
  worry, not work. The stake is what makes prioritisation possible at all.

Closing an item always writes to the journal — a dropped item is data, and it
is how `inaction` patterns are detected.
"""

from __future__ import annotations

from datetime import date

import pytest

from newfin.agenda import (
    MAX_OPEN,
    AgendaError,
    Item,
    ItemStatus,
    close_item,
    load_all,
    open_items,
    save,
)


@pytest.fixture()
def path(tmp_path):
    return tmp_path / "agenda.jsonl"


def _item(**kw) -> Item:
    base = dict(
        title="Rebuild the debt sleeve to 25%",
        why="Debt is 10.98% against a 25% target, and the 2028 deposit needs ₹15L.",
        rupee_stake=558_405.0,
        next_step="₹1,50,000 after 14 Sep, when the ICICI small-cap lot turns long-term.",
        next_step_at=date(2026, 9, 14),
        origin="policy",
    )
    base.update(kw)
    return Item(**base)


# --------------------------------------------------------------------------
# The two constraints
# --------------------------------------------------------------------------

def test_five_items_is_allowed(path) -> None:
    for i in range(MAX_OPEN):
        save(_item(title=f"Item {i}"), path)
    assert len(open_items(path)) == MAX_OPEN


def test_a_sixth_open_item_is_refused(path) -> None:
    for i in range(MAX_OPEN):
        save(_item(title=f"Item {i}"), path)

    with pytest.raises(AgendaError, match="five"):
        save(_item(title="One too many"), path)


def test_closing_one_makes_room(path) -> None:
    items = [save(_item(title=f"Item {i}"), path) for i in range(MAX_OPEN)]
    close_item(items[0].id, ItemStatus.DONE, "Finished.", path)

    save(_item(title="Now there is room"), path)  # must not raise
    assert len(open_items(path)) == MAX_OPEN


def test_an_item_without_a_rupee_stake_is_refused(path) -> None:
    with pytest.raises(AgendaError, match="rupee stake"):
        save(_item(rupee_stake=None), path)


def test_a_zero_stake_is_refused(path) -> None:
    """'Consider reviewing your allocation' is a worry, not work."""
    with pytest.raises(AgendaError, match="rupee stake"):
        save(_item(rupee_stake=0.0), path)


def test_an_item_without_a_next_step_is_refused(path) -> None:
    """An item with no next step is a worry, not a task."""
    with pytest.raises(AgendaError, match="next step"):
        save(_item(next_step="  "), path)


def test_an_item_without_a_why_is_refused(path) -> None:
    with pytest.raises(AgendaError, match="why"):
        save(_item(why=""), path)


# --------------------------------------------------------------------------
# Lifecycle
# --------------------------------------------------------------------------

def test_a_new_item_is_open(path) -> None:
    assert save(_item(), path).status is ItemStatus.OPEN


def test_progress_accumulates_without_closing(path) -> None:
    item = save(_item(), path)
    item.progress.append({"date": "2026-08-12", "note": "HDFC Corporate Bond",
                          "amount": 200_000.0})
    save(item, path, update=True)

    reloaded = open_items(path)[0]
    assert len(reloaded.progress) == 1
    assert reloaded.progress[0]["amount"] == 200_000.0
    assert reloaded.status is ItemStatus.OPEN


@pytest.mark.parametrize(
    "status",
    [ItemStatus.DONE, ItemStatus.ABANDONED, ItemStatus.DECLINED, ItemStatus.DEFERRED],
)
def test_every_terminal_state_removes_it_from_open(path, status) -> None:
    item = save(_item(), path)
    close_item(item.id, status, "A reason.", path)

    assert open_items(path) == []
    assert load_all(path)[0].status is status


def test_closing_requires_a_reason(path) -> None:
    """A dropped item is data. Without the reason it is only an absence."""
    item = save(_item(), path)
    with pytest.raises(AgendaError, match="reason"):
        close_item(item.id, ItemStatus.ABANDONED, "  ", path)


def test_closing_an_unknown_item_is_rejected(path) -> None:
    with pytest.raises(AgendaError, match="unknown"):
        close_item("nope", ItemStatus.DONE, "Done.", path)


def test_history_is_append_only(path) -> None:
    item = save(_item(), path)
    close_item(item.id, ItemStatus.DONE, "Finished.", path)

    lines = path.read_text(encoding="utf-8").strip().split("\n")
    assert len(lines) == 2, "the close is a new record, not an edit"


def test_the_latest_record_wins(path) -> None:
    item = save(_item(), path)
    close_item(item.id, ItemStatus.DEFERRED, "Revisit after March.", path)
    close_item(item.id, ItemStatus.DONE, "Actually finished it.", path)

    assert load_all(path)[0].status is ItemStatus.DONE


# --------------------------------------------------------------------------
# Reading
# --------------------------------------------------------------------------

def test_empty_agenda_is_a_valid_state(path) -> None:
    """docs/11 §4.4 — zero items is the most common correct answer."""
    assert open_items(path) == []
    assert load_all(path) == []


def test_open_items_are_ordered_by_stake(path) -> None:
    save(_item(title="Small", rupee_stake=10_000.0), path)
    save(_item(title="Large", rupee_stake=900_000.0), path)
    assert [i.title for i in open_items(path)] == ["Large", "Small"]


def test_rupee_sign_survives_the_round_trip(path) -> None:
    save(_item(why="Short ₹10,58,405 for the deposit."), path)
    assert "₹" in path.read_text(encoding="utf-8")
    assert "\\u20b9" not in path.read_text(encoding="utf-8")
