"""The standing agenda — open work, not a notification list.

Specified in docs/11-policy-decisions.md §4. Built in Stage 0 to answer two
product questions cheaply: is five the right cap, and does an item without a
rupee stake feel like work?

The distinction from a notification is the point. Notifications are events that
happened; agenda items are work in progress, often spanning months, each with a
why traced to the policy, a plan, accumulated progress, and a next step that
carries its own cost — "wait until 14 Sep, when the lot turns long-term, and
save ₹1,600".

Two constraints are enforced in code rather than encouraged in prose:

  MAX_OPEN = 5.  Six is a backlog, and a backlog is ignored wholesale. A new
  item above the cap must displace one, which forces a real judgement about
  relative importance rather than letting everything be important.

  Every item carries a rupee stake.  "Consider reviewing your allocation" is a
  worry, not work. Without a stake there is nothing to prioritise on.

Storage mirrors the journal: append-only JSONL, latest record wins.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import asdict, dataclass, field
from datetime import date, datetime
from enum import Enum
from pathlib import Path
from typing import Any

DEFAULT_PATH = Path("data/agenda/agenda.jsonl")

#: docs/11 §4.4. Not a soft guideline — a sixth item is refused.
MAX_OPEN = 5

VALID_ORIGINS = {"policy", "monitoring", "planning", "review", "journal", "user"}


class AgendaError(ValueError):
    """An item that would turn the agenda into a backlog."""


class ItemStatus(str, Enum):
    OPEN = "open"
    DONE = "done"
    #: The user chose not to. Journalled as advice_declined — they may be right.
    DECLINED = "declined"
    #: The user chose to wait, with a date.
    DEFERRED = "deferred"
    #: Dropped without being done. How `inaction` patterns are detected.
    ABANDONED = "abandoned"
    #: Waiting on something datable.
    BLOCKED = "blocked"


#: States that free a slot under MAX_OPEN.
_CLOSED = {ItemStatus.DONE, ItemStatus.DECLINED, ItemStatus.DEFERRED,
           ItemStatus.ABANDONED}


@dataclass
class Item:
    title: str
    why: str
    rupee_stake: float | None
    next_step: str
    next_step_at: date | None = None
    origin: str = "user"
    plan: str = ""
    progress: list[dict[str, Any]] = field(default_factory=list)
    policy_version: int | None = None
    status: ItemStatus = ItemStatus.OPEN
    close_reason: str = ""
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    opened_at: str = ""
    closed_at: str = ""

    def validate(self) -> None:
        if not self.title.strip():
            raise AgendaError("an item needs a title")

        if not self.why.strip():
            raise AgendaError(
                "an item needs a why, traced to your policy or a finding. "
                "Without it you will not remember why it mattered."
            )

        if not self.rupee_stake:
            raise AgendaError(
                "an item needs a rupee stake. 'Consider reviewing your "
                "allocation' is a worry, not work — and without a stake there "
                "is nothing to prioritise on."
            )

        if not self.next_step.strip():
            raise AgendaError(
                "an item needs a next step. An item with no next step is a "
                "worry, not a task."
            )

        if self.origin not in VALID_ORIGINS:
            raise AgendaError(
                f"origin {self.origin!r}; expected one of {sorted(VALID_ORIGINS)}"
            )


def _to_json(item: Item) -> str:
    data = asdict(item)
    data["status"] = item.status.value
    data["next_step_at"] = item.next_step_at.isoformat() if item.next_step_at else None
    return json.dumps(data, ensure_ascii=False)


def _from_json(data: dict[str, Any]) -> Item:
    return Item(
        title=data["title"],
        why=data.get("why", ""),
        rupee_stake=data.get("rupee_stake"),
        next_step=data.get("next_step", ""),
        next_step_at=(date.fromisoformat(data["next_step_at"])
                      if data.get("next_step_at") else None),
        origin=data.get("origin", "user"),
        plan=data.get("plan", ""),
        progress=data.get("progress") or [],
        policy_version=data.get("policy_version"),
        status=ItemStatus(data.get("status", "open")),
        close_reason=data.get("close_reason", ""),
        id=data["id"],
        opened_at=data.get("opened_at", ""),
        closed_at=data.get("closed_at", ""),
    )


def load_all(path: Path = DEFAULT_PATH) -> list[Item]:
    """Every item, latest record per id winning. Corrupt lines are skipped."""
    if not path.exists():
        return []

    latest: dict[str, Item] = {}
    order: list[str] = []

    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            item = _from_json(json.loads(line))
        except (json.JSONDecodeError, KeyError, ValueError):
            continue
        if item.id not in latest:
            order.append(item.id)
        latest[item.id] = item

    return [latest[i] for i in order]


def open_items(path: Path = DEFAULT_PATH) -> list[Item]:
    """Open items, largest stake first — the order to work them in."""
    items = [i for i in load_all(path) if i.status not in _CLOSED]
    return sorted(items, key=lambda i: i.rupee_stake or 0.0, reverse=True)


def save(item: Item, path: Path = DEFAULT_PATH, *, update: bool = False) -> Item:
    """Open a new item, or append a revision of an existing one."""
    item.validate()

    if not update:
        existing = open_items(path)
        if len(existing) >= MAX_OPEN:
            smallest = min(existing, key=lambda i: i.rupee_stake or 0.0)
            raise AgendaError(
                f"you already have five open items, which is the cap. Six is a "
                f"backlog, and a backlog gets ignored wholesale.\n"
                f"Close one first — the smallest stake is "
                f"{smallest.rupee_stake:,.0f} on {smallest.title!r}."
            )
        item.opened_at = datetime.now().isoformat(timespec="seconds")

    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(_to_json(item) + "\n")
    return item


def close_item(
    item_id: str, status: ItemStatus, reason: str, path: Path = DEFAULT_PATH
) -> Item:
    """Close an item. Always requires a reason.

    Every terminal state is meant to write a journal entry — a dropped item is
    data, and without the reason it is only an absence.
    """
    if status not in _CLOSED:
        raise AgendaError(f"{status.value!r} is not a closing state")

    if not reason.strip():
        raise AgendaError(
            "closing an item needs a reason. A dropped item is data — it is how "
            "a pattern of inaction is detected — and without the reason it is "
            "only an absence."
        )

    items = {i.id: i for i in load_all(path)}
    if item_id not in items:
        raise AgendaError(f"unknown item {item_id!r}")

    item = items[item_id]
    item.status = status
    item.close_reason = reason
    item.closed_at = datetime.now().isoformat(timespec="seconds")

    with path.open("a", encoding="utf-8") as fh:
        fh.write(_to_json(item) + "\n")
    return item
