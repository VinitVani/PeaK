"""What the tax figures cover, and what they silently leave out.

From DESIGN_RULES.md's table of bugs that already shipped:

    | Tax reported as ₹0 on demat holdings | Read as tax-free rather than
    | unknown |

The mechanism is still there. `tax_positions` skips any holding without
transactions, because a gain cannot be split into long- and short-term without
lot dates. That is correct. What is not correct is presenting the resulting
buckets as if they described the whole portfolio: a demat holding contributes
nothing, and a reader sees a smaller tax bill rather than an incomplete one.

DESIGN_RULES.md rule 9 — *any partial analysis states what it excludes* — so the
numbers have to arrive with their own coverage, in the payload rather than as a
sentence someone remembers to write in the UI.

These also pin the assumed rules. "Verify against current law" is not
actionable unless the figures say which law they assumed; the rates live in
`newfin/config.py` and change with each Finance Act.
"""

from __future__ import annotations

from datetime import date, timedelta

import pytest

from newfin import config
from newfin.analytics import build_report
from newfin.models import AssetClass, Holding, HoldingKind, Portfolio, Txn, TxnKind


@pytest.fixture()
def mixed_book() -> Portfolio:
    """One fund with lots, one demat holding with none.

    The demat side is the whole point: it has real value and a real unrealised
    gain, and contributes nothing to any tax bucket.
    """
    tracked = Holding(
        name="Parag Parikh Flexi Cap Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND,
        asset_class=AssetClass.EQUITY,
        units=1000.0, nav=100.0, value=100_000.0,
        transactions=[
            Txn(date=date(2023, 1, 10), kind=TxnKind.BUY,
                amount=60_000.0, units=1000.0, nav=60.0),
        ],
    )
    demat = Holding(
        name="HDFC Bank Limited",
        kind=HoldingKind.STOCK,
        asset_class=AssetClass.EQUITY,
        isin="INE040A01034",
        units=100.0, nav=1_500.0, value=150_000.0,
    )
    return Portfolio(as_of=date(2026, 7, 27), holdings=[tracked, demat])


def test_the_tax_section_states_the_value_it_could_not_assess(mixed_book):
    """The demat holding is worth more than the fund and taxes nothing.

    Without this the section reports a tax bill computed over 40% of the book
    and says nothing about the other 60%.
    """
    tax = build_report(mixed_book)["tax"]

    assert tax["covers_value"] == pytest.approx(100_000.0)
    assert tax["excludes_value"] == pytest.approx(150_000.0)
    assert tax["covers_value_inr"] == "₹1,00,000"
    assert tax["excludes_value_inr"] == "₹1,50,000"


def test_excluded_value_is_zero_when_every_holding_has_lots(mixed_book):
    """No false alarm. A coverage note that always appears is ignored."""
    complete = Portfolio(
        as_of=mixed_book.as_of,
        holdings=[h for h in mixed_book.holdings if h.transactions],
    )

    tax = build_report(complete)["tax"]

    assert tax["excludes_value"] == pytest.approx(0.0)


def test_coverage_adds_up_to_the_portfolio(mixed_book):
    """Covered plus excluded is the whole book, or one of them is wrong."""
    payload = build_report(mixed_book)

    total = payload["totals"]["value"]
    tax = payload["tax"]

    assert tax["covers_value"] + tax["excludes_value"] == pytest.approx(total)


def test_the_assumed_rules_travel_with_the_figures(mixed_book):
    """"Verify against current law" needs to say which law was assumed.

    Every tax figure carries a "verify against current law" note; it is not actionable if the reader
    cannot see the rate and exemption the estimate used. These change with
    every Finance Act.
    """
    basis = build_report(mixed_book)["tax"]["basis"]

    assert basis["equity_ltcg_rate_pct"] == pytest.approx(
        config.EQUITY_LTCG_RATE * 100
    )
    assert basis["equity_stcg_rate_pct"] == pytest.approx(
        config.EQUITY_STCG_RATE * 100
    )
    assert basis["equity_ltcg_exemption"] == pytest.approx(
        config.EQUITY_LTCG_EXEMPTION
    )
    assert basis["equity_ltcg_exemption_inr"] == "₹1,25,000"
    assert basis["equity_ltcg_months"] == config.EQUITY_LTCG_MONTHS
    assert basis["nonequity_ltcg_months"] == config.NONEQUITY_LTCG_MONTHS
    # Named, so a stale assumption is visible rather than inferred from a rate.
    assert basis["finance_act"] == config.TAX_RULES_AS_OF


def test_a_demat_holding_never_reports_zero_tax(mixed_book):
    """The bug, stated as the assertion that would have caught it.

    A holding with no lots must be absent from the buckets *and* counted in
    the excluded value. Contributing 0 to both is what reads as tax-free.
    """
    payload = build_report(mixed_book)
    tax = payload["tax"]

    demat_value = next(
        h["value"] for h in payload["holdings"] if h["name"] == "HDFC Bank Limited"
    )
    assert tax["excludes_value"] == pytest.approx(demat_value)
    assert tax["excludes_value"] > 0


def test_lots_approaching_long_term_carry_what_waiting_is_worth(mixed_book):
    """The useful line is "waiting saves ₹1,600" — the number, not the date.

    A days-to-long-term countdown with no rupee figure is a fact the reader
    cannot act on.
    """
    approaching = build_report(mixed_book)["tax"]["approaching_long_term"]

    for lot in approaching:
        assert "unrealised_gain_inr" in lot
        assert lot["days_to_long_term"] >= 0
