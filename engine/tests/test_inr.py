"""Rupee formatting: Indian lakh/crore grouping is done in Python, never by a model."""

from __future__ import annotations

import pytest

from newfin.analytics import inr


@pytest.mark.parametrize("value,expected", [
    (0, "₹0"),
    (999, "₹999"),
    (1000, "₹1,000"),
    (99999, "₹99,999"),
    (100000, "₹1,00,000"),            # 1 lakh
    (1418514.32, "₹14,18,514"),       # the observed LLM failure case
    (4541156.41, "₹45,41,156"),
    (10000000, "₹1,00,00,000"),       # 1 crore
    (45411564100, "₹45,41,15,64,100"),
    (-17949, "-₹17,949"),
])
def test_indian_digit_grouping(value, expected):
    assert inr(value) == expected


def test_inr_passes_none_through():
    assert inr(None) is None


def test_report_carries_preformatted_currency():
    """The prompt instructs the model to copy these verbatim, so they must
    actually be present."""
    from newfin import analytics, sample

    rpt = analytics.build_report(sample.build())
    assert rpt["totals"]["value_inr"].startswith("₹")
    assert rpt["tax"]["summary_inr"]["equity_ltcg_inr"].startswith("₹")
    assert all(h["value_inr"].startswith("₹") for h in rpt["holdings"])


def test_every_rupee_field_has_a_preformatted_sibling():
    """Regression. The agent run wrote ₹441,595.50 with Western grouping
    because `allocation[].value` had no `_inr` sibling to copy, so the model
    formatted it itself — the exact failure the `_inr` convention exists to
    prevent. Any rupee field without one is an invitation to repeat it."""
    from newfin import analytics, sample

    report = analytics.build_report(sample.build())
    offenders = []

    def check(row: dict, where: str) -> None:
        for key, value in row.items():
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                continue
            if any(t in key for t in ("pct", "_pp", "days", "count", "tokens",
                                      "years", "stocks", "months")):
                continue
            if key.endswith("_inr") or f"{key}_inr" in row:
                continue
            offenders.append(f"{where}.{key}")

    check(report["totals"], "totals")
    for row in report["allocation"]:
        check(row, "allocation")
    for row in report["concentration"]:
        check(row, "concentration")

    assert not offenders, f"rupee fields with no _inr sibling: {offenders}"
