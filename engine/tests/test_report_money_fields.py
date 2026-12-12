"""Hard rule 3, enforced mechanically: every rupee value ships an `*_inr`.

    | Money | Every rupee value ships a preformatted `*_inr` string with Indian
    | lakh/crore grouping. The client and the model never format currency.

The rule exists because a model once rendered ₹14,18,514 as ₹1,41,851.432, and
because Indian grouping is not what any locale library does by default. It only
holds if the string is actually *there* — a field with no `_inr` companion
forces its consumer to either format the number itself or drop it.

Both happened. `holdings[].invested` shipped with no `invested_inr`, and
`web/lib/api.ts` nonetheless declared `invested_inr: string | null` — a type
describing a field that did not exist, so the holdings table would have rendered
`undefined` for every cost basis. `tax.summary.estimated_equity_tax` had the
same gap.

A checklist would not have caught this. A test walking the payload does.
"""

from __future__ import annotations

import pytest

from newfin.analytics import build_report

#: Substrings that mark a field as an amount of money. Deliberately broad: a
#: false positive here costs one `_inr` field, a false negative ships a number
#: someone has to format by hand.
MONEY_HINTS = (
    "value", "invested", "pnl", "amount", "gain", "loss", "cost", "tax",
    "proceeds", "principal", "balance", "corpus", "contribution",
    # The tax fields are rupee amounts whose names contain no money word at
    # all — `equity_ltcg` is as much a rupee figure as `invested`. The first
    # version of this list missed every one of them, which is a good argument
    # for extending it when a section is added rather than trusting the words.
    "ltcg", "stcg", "exemption",
)

#: Ratios and counts that merely contain a money word. These are not amounts.
NOT_MONEY_SUFFIXES = (
    "_pct", "_pp", "_count", "_n", "_days", "_years", "_months", "_rate",
)


def _is_money_field(key: str, value: object) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if key.endswith(NOT_MONEY_SUFFIXES) or key.endswith("_inr"):
        return False
    return any(hint in key.lower() for hint in MONEY_HINTS)


def _has_inr(key: str, node: dict, parent: dict | None, node_key: str | None) -> bool:
    """Is the preformatted string reachable for `key`?

    Two shapes are in use and both are fine. Most sections put the string
    alongside its number (`value` / `value_inr`). The tax section instead
    mirrors the whole dict — `tax.summary.equity_ltcg` has its string at
    `tax.summary_inr.equity_ltcg_inr`.

    An earlier version of this checker knew only the first shape, reported the
    tax fields as violations, and I "fixed" the core to match — which broke the
    consumer that rounds every value in that dict. The mirror was never the bug.
    Read the payload before changing it.
    """
    if f"{key}_inr" in node:
        return True
    if parent is not None and node_key is not None:
        mirror = parent.get(f"{node_key}_inr")
        if isinstance(mirror, dict) and f"{key}_inr" in mirror:
            return True
    return False


def _violations(
    node: object,
    path: str = "",
    parent: dict | None = None,
    node_key: str | None = None,
) -> list[str]:
    """Every money-shaped number with no reachable `*_inr` string."""
    found: list[str] = []
    if isinstance(node, dict):
        for key, value in node.items():
            here = f"{path}.{key}" if path else key
            if _is_money_field(key, value) and not _has_inr(key, node, parent, node_key):
                found.append(f"{here} = {value!r}")
            found.extend(_violations(value, here, node, key))
    elif isinstance(node, list):
        for index, value in enumerate(node):
            found.extend(_violations(value, f"{path}[{index}]", parent, node_key))
    return found


def test_every_money_field_in_the_report_ships_its_inr_string(demo_portfolio):
    """Walk the whole payload, not a list of known fields.

    Checking named fields would pass for exactly as long as nobody adds one —
    which is the failure this is written against.
    """
    payload = build_report(demo_portfolio)

    violations = _violations(payload)

    assert violations == [], (
        "money fields with no preformatted `_inr` companion:\n  "
        + "\n  ".join(violations)
        + "\n\nDESIGN_RULES.md rule 3 — the client and the model never format "
          "currency, so the string has to come from here."
    )


def test_the_inr_strings_actually_carry_indian_grouping(demo_portfolio):
    """`_inr` present but Western-grouped would satisfy the rule above and
    still be wrong. ₹14,18,514 is the shape; ₹1,418,514 is not."""
    payload = build_report(demo_portfolio)
    total = payload["totals"]["value_inr"]

    assert total.startswith("₹")
    # Indian grouping puts the first separator three digits from the end and
    # every later one two digits apart.
    digits = total.lstrip("-₹")
    groups = digits.split(",")
    if len(groups) > 1:
        assert len(groups[-1]) == 3, total
        assert all(len(g) == 2 for g in groups[1:-1]), total


def test_the_detector_would_notice_a_missing_field(demo_portfolio):
    """The guard above is only worth having if it can fail.

    Both real violations are fixed, so without this the test would pass on an
    empty list forever and nobody would know if `_violations` broke.
    """
    payload = build_report(demo_portfolio)
    payload["holdings"][0].pop("value_inr")

    assert any("value" in v for v in _violations(payload))


@pytest.fixture()
def demo_portfolio():
    """A book with both known and unknown cost basis.

    Both halves are load-bearing. The tracked fund exercises the tax and XIRR
    branches, which is where the second missing `_inr` was hiding. The demat
    holding has `invested = None`, which must be read as unknown rather than as
    a missing `_inr` — and never written as 0.
    """
    from datetime import date

    from newfin.models import (
        AssetClass, Holding, HoldingKind, Portfolio, Txn, TxnKind,
    )

    tracked = Holding(
        name="Parag Parikh Flexi Cap Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND,
        asset_class=AssetClass.EQUITY,
        units=1000.0,
        nav=100.0,
        value=100_000.0,
        transactions=[
            Txn(date=date(2023, 1, 10), kind=TxnKind.BUY,
                amount=60_000.0, units=800.0, nav=75.0),
            Txn(date=date(2024, 6, 5), kind=TxnKind.BUY,
                amount=18_000.0, units=200.0, nav=90.0),
        ],
    )
    demat = Holding(
        name="HDFC Bank Limited",
        kind=HoldingKind.STOCK,
        asset_class=AssetClass.EQUITY,
        isin="INE040A01034",
        units=100.0,
        nav=1_500.0,
        value=150_000.0,
    )
    debt = Holding(
        name="ICICI Prudential Corporate Bond Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND,
        asset_class=AssetClass.DEBT,
        units=500.0,
        nav=60.0,
        value=30_000.0,
        transactions=[
            Txn(date=date(2023, 3, 1), kind=TxnKind.BUY,
                amount=25_000.0, units=500.0, nav=50.0),
        ],
    )
    return Portfolio(as_of=date(2026, 7, 27), holdings=[tracked, demat, debt])
