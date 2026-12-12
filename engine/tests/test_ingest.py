"""Round-trip tests for CAS ingestion.

Real statements can't be committed as fixtures — they're personal financial
data. Instead each test synthesises a CAMS DETAILED CAS PDF from a known
portfolio, parses it back through the real `casparser` path, and asserts the
numbers survive the trip.

This is the only coverage `ingest.py` can realistically have, and it catches
the failure mode that matters: a layout or parser change silently dropping
transactions. A dropped transaction doesn't error — it quietly corrupts XIRR
and cost basis.
"""

from __future__ import annotations

from datetime import date

import pytest

from newfin import analytics, ingest, sample
from newfin.models import HoldingKind

PAN = "ABCDE1234F"


@pytest.fixture(scope="module")
def portfolio():
    return sample.build()


@pytest.fixture(scope="module")
def cas_pdf(tmp_path_factory, portfolio):
    """Generate the synthetic CAS once for the whole module."""
    synth_cas = pytest.importorskip(
        "newfin.synth_cas",
        reason="reportlab not installed (dev extra)",
    )
    out = tmp_path_factory.mktemp("cas") / "synthetic_cams.pdf"
    return synth_cas.write_cas(portfolio, out, PAN)


@pytest.fixture(scope="module")
def parsed(cas_pdf):
    return ingest.load_cas(cas_pdf, PAN)


def test_wrong_password_is_rejected(cas_pdf):
    from casparser.exceptions import IncorrectPasswordError

    with pytest.raises(IncorrectPasswordError):
        ingest.load_cas(cas_pdf, "WRONG1234X")


def test_investor_and_period_survive(parsed, portfolio):
    assert parsed.investor_name == portfolio.investor_name.upper()
    assert parsed.as_of == portfolio.as_of


def test_all_mutual_fund_schemes_are_found(parsed, portfolio):
    expected = {h.name for h in portfolio.holdings if h.transactions}
    got = {h.name for h in parsed.holdings}
    assert got == expected


def test_no_equity_in_a_cams_statement(parsed):
    """A CAMS CAS covers mutual fund folios only — demat equity comes from a
    separate NSDL/CDSL statement."""
    assert all(h.kind == HoldingKind.MUTUAL_FUND for h in parsed.holdings)


def test_every_transaction_survives_page_breaks(parsed, portfolio):
    """The regression this fixture exists for.

    A real CAS repeats the transaction table header on every page. Without it
    the parser stops recognising rows after a page break and drops the rest of
    the table — 64 SIP instalments parsed as 39, with no error raised.
    """
    expected = {h.name: len(h.transactions)
                for h in portfolio.holdings if h.transactions}
    got = {h.name: len(h.transactions) for h in parsed.holdings}
    assert got == expected
    # The long SIP histories are the ones that span pages.
    assert max(got.values()) > 40


def test_parser_reports_no_balance_mismatch(parsed):
    """casparser independently recomputes closing unit balance from the
    transaction rows. A warning here means units or amounts were mis-parsed."""
    mismatches = [w for w in parsed.warnings if "mismatch" in w.lower()]
    assert not mismatches, mismatches


def test_cost_basis_round_trips(parsed, portfolio):
    direct = {h.name: h.cost_basis for h in portfolio.holdings if h.transactions}
    for h in parsed.holdings:
        assert h.cost_basis == pytest.approx(direct[h.name], abs=1.0)


def test_per_scheme_xirr_round_trips(parsed, portfolio):
    """The end-to-end assertion: identical XIRR whether computed from the
    in-memory portfolio or from the same data via a generated-and-reparsed
    PDF."""
    direct = {
        h.name: analytics.holding_xirr(h, portfolio.as_of)
        for h in portfolio.holdings
        if h.transactions
    }
    for h in parsed.holdings:
        want = direct[h.name]
        got = analytics.holding_xirr(h, parsed.as_of)
        assert got is not None and want is not None
        assert got == pytest.approx(want, abs=1e-3)


def test_portfolio_totals_round_trip(parsed, portfolio):
    mf_only = [h for h in portfolio.holdings if h.transactions]
    expected_invested = sum(h.cost_basis or 0.0 for h in mf_only)
    assert parsed.total_invested == pytest.approx(expected_invested, abs=10.0)


def test_asset_classes_are_assigned(parsed):
    """Classification runs off the scheme name in the PDF, so it must survive
    the round trip rather than falling back to OTHER for everything."""
    classes = {h.asset_class.value for h in parsed.holdings}
    assert "equity" in classes
    assert "debt" in classes
    assert classes != {"other"}


def test_merge_dedupes_on_isin(parsed):
    """Merging a demat snapshot into a CAMS statement must not double-count a
    scheme present in both."""
    from newfin.models import AssetClass, Holding, Portfolio

    with_isin = next(h for h in parsed.holdings if h.isin)
    snapshot = Portfolio(
        as_of=date.today(),
        holdings=[
            Holding(
                name=with_isin.name,
                kind=HoldingKind.MUTUAL_FUND,
                asset_class=AssetClass.EQUITY,
                isin=with_isin.isin,
                units=with_isin.units,
                nav=with_isin.nav,
                value=with_isin.value,
            )
        ],
    )
    before = len(parsed.holdings)
    parsed.merge(snapshot)
    assert len(parsed.holdings) == before, "ISIN duplicate was not deduped"
    # The record with transaction history must win.
    kept = next(h for h in parsed.holdings if h.isin == with_isin.isin)
    assert kept.has_transaction_history
