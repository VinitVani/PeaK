"""The Investment Policy — a short, versioned document you write and defend.

Specified in docs/11-policy-decisions.md §2. This is the CLI form, built first
to answer a product question cheaply: is a policy something a person actually
maintains? Twenty-two days of web UI in Stage 4 assume the answer is yes.

Three properties carry the design:

  Every rule has a date and a reason.  A rule without its reason becomes cargo
  cult within a year, and cannot be argued for when a bull market makes
  breaking it attractive.

  Versions are append-only.  A small-cap ceiling raised right after small-caps
  ran 40% is precisely the behavioural evidence the product exists to surface.
  Editing in place erases it.

  Nothing is derived from current holdings.  Targets inferred from what you
  already own make every allocation self-justifying, so a breach becomes
  impossible by construction.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from datetime import date
from pathlib import Path
from typing import Any

import yaml

DEFAULT_STORE = Path("data/policy")

VALID_PROPOSERS = {"user", "mira"}
_VERSION_FILE = re.compile(r"^v(\d+)\.ya?ml$")


class PolicyError(ValueError):
    """A policy that would be meaningless if accepted."""


@dataclass
class Sleeve:
    """One asset class, its target weight, and how far it may drift."""

    asset_class: str
    target_pct: float
    band_pp: float

    def breach(self, actual_pct: float) -> float:
        """Percentage points outside the band. 0.0 when within it.

        Signed: negative below the floor, positive above the ceiling.
        """
        if actual_pct > self.target_pct + self.band_pp:
            return actual_pct - (self.target_pct + self.band_pp)
        if actual_pct < self.target_pct - self.band_pp:
            return actual_pct - (self.target_pct - self.band_pp)
        return 0.0


@dataclass
class Rule:
    """A constraint you committed to, with the reason you gave at the time."""

    id: str
    text: str
    rationale: str
    set_on: date
    proposed_by: str = "user"
    # A declarative check, or None when the rule is judgement rather than
    # arithmetic. `None` is honest: policy_check reports it as manual rather
    # than silently passing it.
    check: dict[str, Any] | None = None


@dataclass
class LiquidityCommitment:
    """Money that must be reachable by a date, whatever the market is doing."""

    amount: float
    by_date: date
    note: str = ""


@dataclass
class Policy:
    version: int
    purpose: str
    horizon_note: str
    allocation: list[Sleeve] = field(default_factory=list)
    rules: list[Rule] = field(default_factory=list)
    liquidity: list[LiquidityCommitment] = field(default_factory=list)
    review_cadence: str = "quarterly"
    review_triggers: list[str] = field(default_factory=list)
    change_note: str = ""
    effective_from: date = field(default_factory=date.today)

    def validate(self) -> None:
        total = sum(s.target_pct for s in self.allocation)
        if self.allocation and abs(total - 100.0) > 0.01:
            raise PolicyError(
                f"Allocation targets sum to {total:.2f}%. They must sum to 100% "
                "— a policy that does not add up cannot report a breach."
            )

        seen: set[str] = set()
        for sleeve in self.allocation:
            if sleeve.asset_class in seen:
                raise PolicyError(f"duplicate sleeve: {sleeve.asset_class!r}")
            seen.add(sleeve.asset_class)
            if sleeve.band_pp <= 0:
                raise PolicyError(
                    f"{sleeve.asset_class!r} has a band of {sleeve.band_pp}. "
                    "A zero band means every daily tick is a breach."
                )

        for rule in self.rules:
            if not rule.rationale.strip():
                raise PolicyError(
                    f"rule {rule.id!r} has no rationale. Every rule records why "
                    "it was set — without it the rule cannot be defended later."
                )
            if rule.proposed_by not in VALID_PROPOSERS:
                raise PolicyError(
                    f"rule {rule.id!r} has proposed_by={rule.proposed_by!r}; "
                    f"expected one of {sorted(VALID_PROPOSERS)}"
                )

    def sleeve(self, asset_class: str) -> Sleeve | None:
        for s in self.allocation:
            if s.asset_class == asset_class:
                return s
        return None


# --------------------------------------------------------------------------
# The starting draft
# --------------------------------------------------------------------------

def default_policy() -> Policy:
    """A first draft to argue with — deliberately not a recommendation.

    Takes no portfolio, and must never take one (docs/11 §2.6). The numbers
    are conventional starting points, and the rules are placeholders whose
    rationale the user is expected to replace with their own reasoning.
    """
    today = date.today()
    return Policy(
        version=1,
        purpose="TODO — what is this money for, in your own words?",
        horizon_note="TODO — when do you need it, and how firmly?",
        allocation=[
            Sleeve("equity", 65.0, 5.0),
            Sleeve("debt", 25.0, 5.0),
            Sleeve("gold", 5.0, 2.0),
            Sleeve("international", 5.0, 2.0),
        ],
        rules=[
            Rule(
                id="direct-plans-only",
                text="Direct plans only.",
                rationale=(
                    "TODO — replace with your reason. Regular plans cost "
                    "roughly 0.75% a year, forever."
                ),
                set_on=today,
                check={"kind": "no_plan_type", "plan": "regular"},
            ),
        ],
        liquidity=[],
        review_cadence="quarterly",
        review_triggers=[
            "any sleeve outside its band",
            "a single holding above 15% of the book",
            "a fund changes manager or SEBI category",
        ],
        change_note="",
        effective_from=today,
    )


# --------------------------------------------------------------------------
# Persistence — append-only versions
# --------------------------------------------------------------------------

_HEADER = """\
# NewFin — Investment Policy, version {version}
#
# This is yours. Edit it freely, then run `newfin policy check`.
#
# Every rule carries `set_on` and `rationale` — not decoration. In a year you
# will want to break one of these, and the reason you wrote is the only thing
# that will argue back.
#
# Versions are append-only: `newfin policy edit` writes v{next} and leaves this
# file exactly as it is.
"""


def _to_plain(policy: Policy) -> dict[str, Any]:
    data = asdict(policy)
    for rule in data["rules"]:
        if rule.get("check") is None:
            rule.pop("check", None)
    return data


def _from_plain(data: dict[str, Any]) -> Policy:
    return Policy(
        version=int(data["version"]),
        purpose=data.get("purpose", ""),
        horizon_note=data.get("horizon_note", ""),
        allocation=[Sleeve(**s) for s in data.get("allocation") or []],
        rules=[Rule(**r) for r in data.get("rules") or []],
        liquidity=[LiquidityCommitment(**c) for c in data.get("liquidity") or []],
        review_cadence=data.get("review_cadence", "quarterly"),
        review_triggers=list(data.get("review_triggers") or []),
        change_note=data.get("change_note", ""),
        effective_from=data.get("effective_from") or date.today(),
    )


def list_versions(store: Path = DEFAULT_STORE) -> list[int]:
    if not store.exists():
        return []
    found = []
    for path in store.iterdir():
        match = _VERSION_FILE.match(path.name)
        if match:
            found.append(int(match.group(1)))
    return sorted(found)


def next_version(store: Path = DEFAULT_STORE) -> int:
    versions = list_versions(store)
    return (versions[-1] + 1) if versions else 1


def load_policy(path: Path) -> Policy:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise PolicyError(f"{path} does not contain a policy document")
    return _from_plain(data)


def current_policy(store: Path = DEFAULT_STORE) -> Policy | None:
    versions = list_versions(store)
    if not versions:
        return None
    return load_policy(store / f"v{versions[-1]}.yaml")


def save_new_version(policy: Policy, store: Path = DEFAULT_STORE) -> Path:
    """Write the next version. Never modifies an existing file."""
    version = next_version(store)

    if version > 1 and not policy.change_note.strip():
        raise PolicyError(
            "A new version needs a change_note saying what changed and why. "
            "The edit history is the evidence — an unexplained change is a "
            "gap in it."
        )

    policy.version = version
    policy.validate()

    store.mkdir(parents=True, exist_ok=True)
    path = store / f"v{version}.yaml"
    if path.exists():  # pragma: no cover — defensive; versions never collide
        raise PolicyError(f"{path} already exists; versions are append-only")

    body = yaml.safe_dump(
        _to_plain(policy), sort_keys=False, allow_unicode=True, default_flow_style=False
    )
    path.write_text(
        _HEADER.format(version=version, next=version + 1) + "\n" + body,
        encoding="utf-8",
    )
    return path
