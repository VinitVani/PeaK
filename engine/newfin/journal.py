"""The decision journal — what you decided, why, and whether it worked.

Specified in docs/11-policy-decisions.md §3. This is the CLI form, built in
Stage 0 to answer a product question cheaply: is decision capture tolerable, or
is it a chore? Twenty-eight slices in Stage 4 assume the former.

**The critical property is that reasoning is captured before the outcome is
known.** Everything else about a decision is reconstructable from a CAS months
later — the date, the amount, the fund, even the market context. Why you did it
is not. Retrospective reasoning is reconstructed and self-flattering, which is
exactly what makes a decision journal worth keeping and exactly what a
transaction list can never provide.

Storage is JSONL, append-only. One decision per line, independently parseable,
so a corrupt tail cannot destroy the history before it. Outcomes are appended
as separate records rather than edited in, for the same reason the policy is
versioned: the history is the evidence.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import asdict, dataclass, field
from datetime import date, datetime
from enum import Enum
from pathlib import Path
from typing import Any

from .models import Portfolio

DEFAULT_PATH = Path("data/journal/journal.jsonl")


class JournalError(ValueError):
    """An entry that would be misleading if stored."""


class DecisionKind(str, Enum):
    TRADE = "trade"
    POLICY = "policy"
    ADVICE_ACCEPTED = "advice_accepted"
    #: Retained deliberately. An advisory relationship where declined advice
    #: vanishes has no accountability in either direction.
    ADVICE_DECLINED = "advice_declined"
    DEFERRED = "deferred"
    #: Written by a review when something flagged was never acted on.
    INACTION = "inaction"


@dataclass
class Decision:
    kind: DecisionKind
    decided_on: date
    summary: str
    #: The user's own words. Empty is meaningful — they declined to say — and
    #: must never be filled in on their behalf.
    rationale: str = ""
    #: Auto-captured at write time. See capture_context().
    context: dict[str, Any] = field(default_factory=dict)
    #: What Mira said at the time, if anything, and under which opinion mode.
    mira_position: str = ""
    holding: str | None = None
    id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    recorded_at: str = ""
    #: Never written at decision time. Populated by record_outcome() later.
    outcome: dict[str, Any] | None = None


#: A decision recorded within this many days of being made gets a
#: contemporaneous snapshot. Beyond it, today's portfolio is not what the user
#: was looking at, and labelling it "at the time" would be a lie.
CONTEMPORANEOUS_DAYS = 7


def capture_context(
    portfolio: Portfolio | None, decided_on: date | None = None
) -> dict[str, Any]:
    """Snapshot the state that makes a later retrospective honest.

    The user will not remember that ₹2.4L had been sitting idle for 71 days,
    or that the international sleeve was at 1.1% against a 5% target. Those
    facts are what turn "the fund underperformed" into "the entry point was
    poor, and here is what you were looking at".

    **A backdated decision gets no snapshot.** Today's allocation is not what
    the user saw in November 2024, and recording it under a 2024 date would
    manufacture exactly the false retrospective this journal exists to prevent.
    The gap is recorded explicitly instead.

    Returns {} when no portfolio is available. An honest absence beats a
    fabricated snapshot.
    """
    if portfolio is None:
        return {}

    if decided_on is not None:
        age_days = (date.today() - decided_on).days
        if age_days > CONTEMPORANEOUS_DAYS:
            return {
                "contemporaneous": False,
                "note": (
                    f"Recorded {age_days} days after the decision, so there is "
                    "no snapshot of what the portfolio looked like at the time."
                ),
            }

    total = portfolio.total_value
    by_class = portfolio.by_asset_class()

    return {
        "contemporaneous": True,
        "captured_at": datetime.now().isoformat(timespec="seconds"),
        "as_of": portfolio.as_of.isoformat(),
        "total_value": total,
        "allocation_pct": {
            asset_class.value: round(value / total * 100, 4) if total else 0.0
            for asset_class, value in by_class.items()
        },
        "holding_count": len(portfolio.holdings),
    }


def _to_json(decision: Decision) -> str:
    data = asdict(decision)
    data["kind"] = decision.kind.value
    data["decided_on"] = decision.decided_on.isoformat()
    # ensure_ascii=False or the rupee sign leaks as ₹ — the journal is
    # meant to be readable in a text editor.
    return json.dumps(data, ensure_ascii=False)


def _from_json(data: dict[str, Any]) -> Decision:
    return Decision(
        kind=DecisionKind(data["kind"]),
        decided_on=date.fromisoformat(data["decided_on"]),
        summary=data["summary"],
        rationale=data.get("rationale", ""),
        context=data.get("context") or {},
        mira_position=data.get("mira_position", ""),
        holding=data.get("holding"),
        id=data["id"],
        recorded_at=data.get("recorded_at", ""),
        outcome=data.get("outcome"),
    )


def append(
    decision: Decision,
    path: Path = DEFAULT_PATH,
    *,
    portfolio: Portfolio | None = None,
) -> Decision:
    """Record a decision. Context is captured now; the outcome is not."""
    if not decision.summary.strip():
        raise JournalError("a decision needs a summary — what did you do?")

    if not decision.context:
        decision.context = capture_context(portfolio, decision.decided_on)
    decision.recorded_at = datetime.now().isoformat(timespec="seconds")
    decision.outcome = None

    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as fh:
        fh.write(_to_json(decision) + "\n")
    return decision


def record_outcome(
    decision_id: str, outcome: dict[str, Any], path: Path = DEFAULT_PATH
) -> None:
    """Append an outcome record. The original entry is never modified."""
    known = {d.id for d in load_all(path)}
    if decision_id not in known:
        raise JournalError(f"unknown decision {decision_id!r}")

    record = {
        "record": "outcome",
        "id": decision_id,
        "outcome": outcome,
        "recorded_at": datetime.now().isoformat(timespec="seconds"),
    }
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, ensure_ascii=False) + "\n")


def load_all(path: Path = DEFAULT_PATH) -> list[Decision]:
    """Every decision, in the order written, with outcomes folded in.

    A line that will not parse is skipped rather than raising: a corrupt tail
    must not cost you the history before it.
    """
    if not path.exists():
        return []

    decisions: list[Decision] = []
    outcomes: dict[str, dict[str, Any]] = {}

    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            data = json.loads(line)
        except json.JSONDecodeError:
            continue

        if data.get("record") == "outcome":
            # Later records win, so a revisit can be re-run as evidence accrues.
            outcomes[data["id"]] = data["outcome"]
            continue

        try:
            decisions.append(_from_json(data))
        except (KeyError, ValueError):
            continue

    for decision in decisions:
        if decision.id in outcomes:
            decision.outcome = outcomes[decision.id]
    return decisions


def outcome_for(decision_id: str, path: Path = DEFAULT_PATH) -> dict[str, Any] | None:
    for decision in load_all(path):
        if decision.id == decision_id:
            return decision.outcome
    return None


def undocumented(path: Path = DEFAULT_PATH) -> list[Decision]:
    """Entries where the user declined to give a reason.

    Not a backlog to clear. Repeated blanks are themselves a signal about how
    decisions are being made, and docs/11 §3.6 caps the prompting at two asks.
    """
    return [d for d in load_all(path) if not d.rationale.strip()]
