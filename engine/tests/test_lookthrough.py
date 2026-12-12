"""Tests for look-through and fund overlap.

The spreadsheet parser has to survive real-world AMC files: header wording
varies per house, a title block sits above the table, and section labels and
total rows are interleaved with actual positions. A total row silently treated
as a holding would double-count exposure, so those cases are pinned here.
"""

from __future__ import annotations

from datetime import date

import pytest

from newfin import lookthrough
from newfin.lookthrough import FundHoldings, StockPosition
from newfin.models import AssetClass, Holding, HoldingKind, Portfolio

pytest.importorskip("openpyxl", reason="openpyxl not installed")


@pytest.fixture(scope="module")
def holdings_dir(tmp_path_factory):
    from newfin import synth_holdings

    d = tmp_path_factory.mktemp("holdings")
    synth_holdings.write_all(d, as_of=date(2026, 6, 30))
    return d


@pytest.fixture(scope="module")
def funds(holdings_dir):
    parsed, errors = lookthrough.load_holdings_dir(holdings_dir)
    assert not errors, errors
    return parsed


# --- parsing -----------------------------------------------------------------


def test_all_disclosure_variants_parse(funds):
    """The fixture writes three different header wordings, matching the
    variation across AMC formats."""
    assert len(funds) == 3
    assert all(f.positions for f in funds)


def test_scheme_name_read_from_title_block(funds):
    names = {f.scheme_name for f in funds}
    assert "Parag Parikh Flexi Cap Fund" in names
    assert "UTI Nifty 50 Index Fund" in names


def test_total_and_section_rows_are_not_treated_as_positions(funds):
    """'Total', 'Grand Total', 'TREPS', 'Net Receivables' and section headers
    all appear in the fixture. Counting any of them as a holding would inflate
    exposure."""
    for f in funds:
        for p in f.positions:
            lowered = p.name.lower()
            assert not lowered.startswith("total")
            assert not lowered.startswith("grand total")
            assert "treps" not in lowered
            assert "receivable" not in lowered
            assert "equity & equity related" not in lowered


def test_weights_are_plausible(funds):
    for f in funds:
        assert all(0 < p.weight_pct < 100 for p in f.positions)
        # Equity sleeve only — never the full 100% of the fund.
        assert f.disclosed_weight < 100


def test_isins_are_recognised_as_listed_equity(funds):
    for f in funds:
        assert f.equity_positions, f"{f.scheme_name} has no listed equity"
        assert all(p.isin and p.isin.startswith("INE") for p in f.equity_positions)


def test_unparseable_file_is_reported_not_raised(tmp_path):
    junk = tmp_path / "not_a_disclosure.csv"
    junk.write_text("this,is,not\na,holdings,table\n")
    parsed, errors = lookthrough.load_holdings_dir(tmp_path)
    assert parsed == []
    assert len(errors) == 1 and "not_a_disclosure.csv" in errors[0]
    # The filename must not be prefixed twice.
    assert errors[0].count("not_a_disclosure.csv") == 1


def test_one_bad_file_does_not_block_the_good_ones(holdings_dir, tmp_path):
    """A single failed download shouldn't lose the whole analysis."""
    import shutil

    for f in holdings_dir.iterdir():
        shutil.copy(f, tmp_path / f.name)
    (tmp_path / "broken.csv").write_text("garbage,rows\nno,table\n")

    parsed, errors = lookthrough.load_holdings_dir(tmp_path)
    assert len(parsed) == 3
    assert len(errors) == 1


def test_csv_disclosures_parse(tmp_path):
    (tmp_path / "fund.csv").write_text(
        "Monthly Portfolio\n"
        "Some Equity Fund\n"
        "Name of the Instrument,ISIN,% to Net Assets\n"
        "Equity & Equity Related\n"
        "HDFC Bank Limited,INE040A01034,8.10\n"
        "Infosys Limited,INE009A01021,5.00\n"
        "Total,,13.10\n"
    )
    parsed, errors = lookthrough.load_holdings_dir(tmp_path)
    assert not errors
    assert len(parsed) == 1
    assert len(parsed[0].positions) == 2


# --- fund matching -----------------------------------------------------------


def test_matches_across_naming_differences(funds):
    """A CAS says 'Parag Parikh Flexi Cap Fund - Direct Growth'; the AMC file
    says 'Parag Parikh Flexi Cap Fund'."""
    m = lookthrough.match_fund("Parag Parikh Flexi Cap Fund - Direct Growth", funds)
    assert m is not None and "Parag Parikh" in m.scheme_name


def test_unrelated_fund_does_not_match(funds):
    assert lookthrough.match_fund("SBI Gold ETF Fund of Fund", funds) is None


def test_similar_but_distinct_funds_do_not_cross_match(funds):
    """Small cap must not match the index fund just because both are funds."""
    m = lookthrough.match_fund("Nippon India Small Cap Fund - Direct Growth", funds)
    assert m is not None and "Small Cap" in m.scheme_name


# --- overlap -----------------------------------------------------------------


def _fund(name: str, positions: list[tuple[str, str, float]]) -> FundHoldings:
    return FundHoldings(
        scheme_name=name,
        positions=[StockPosition(name=n, isin=i, weight_pct=w)
                   for n, i, w in positions],
    )


def test_identical_funds_overlap_equals_their_equity_weight():
    """Sum-of-minimums is bounded by the fund's disclosed equity weight, not
    by 100 — two identical funds each 60% in equity score 60."""
    f = _fund("A", [("HDFC Bank", "INE040A01034", 40.0),
                    ("Infosys", "INE009A01021", 20.0)])
    assert lookthrough.overlap_pct(f, f) == pytest.approx(60.0)


def test_disjoint_funds_have_zero_overlap():
    a = _fund("A", [("HDFC Bank", "INE040A01034", 40.0)])
    b = _fund("B", [("Infosys", "INE009A01021", 40.0)])
    assert lookthrough.overlap_pct(a, b) == 0.0


def test_overlap_takes_the_smaller_weight():
    """Shared stock at 10% in one fund and 4% in the other contributes 4."""
    a = _fund("A", [("HDFC Bank", "INE040A01034", 10.0),
                    ("Coal India", "INE522F01014", 5.0)])
    b = _fund("B", [("HDFC Bank", "INE040A01034", 4.0),
                    ("Infosys", "INE009A01021", 9.0)])
    assert lookthrough.overlap_pct(a, b) == pytest.approx(4.0)


def test_overlap_is_symmetric():
    a = _fund("A", [("HDFC Bank", "INE040A01034", 10.0)])
    b = _fund("B", [("HDFC Bank", "INE040A01034", 4.0)])
    assert lookthrough.overlap_pct(a, b) == lookthrough.overlap_pct(b, a)


def test_fixture_index_and_flexicap_overlap_but_smallcap_does_not(funds):
    from newfin import sample

    matrix = lookthrough.overlap_matrix(sample.build(), funds, threshold=10.0)
    by_pair = {
        frozenset((r["fund_a"].split(" - ")[0], r["fund_b"].split(" - ")[0])):
            r["overlap_pct"]
        for r in matrix["pairs"]
    }
    flexi_index = by_pair[frozenset((
        "Parag Parikh Flexi Cap Fund", "UTI Nifty 50 Index Fund"))]
    flexi_small = by_pair[frozenset((
        "Parag Parikh Flexi Cap Fund", "Nippon India Small Cap Fund"))]
    assert flexi_index > 10.0
    assert flexi_small == 0.0


# --- look-through ------------------------------------------------------------


def test_look_through_aggregates_a_stock_across_funds(funds):
    from newfin import sample

    lt = lookthrough.look_through(sample.build(), funds)
    hdfc = next(e for e in lt["top_exposures"] if "HDFC Bank" in e["name"])
    # Held by the flexi-cap, the index fund, and directly in demat.
    assert len(hdfc["held_via"]) == 3
    assert hdfc["pct_of_portfolio"] > 0


def test_look_through_reports_unmatched_coverage(funds):
    """Debt, gold and international funds have no equity disclosure in the
    fixture set. Their value must be reported as unseen, not silently ignored —
    otherwise the exposures look like exact totals when they're floors."""
    from newfin import sample

    lt = lookthrough.look_through(sample.build(), funds)
    cov = lt["coverage"]
    assert cov["unmatched_fund_value"] > 0
    assert cov["matched_fund_value"] > 0
    assert len(cov["unmatched_funds"]) == 3


def test_direct_equity_counts_toward_exposure(funds):
    """A stock held directly and inside a fund is one exposure, not two."""
    p = Portfolio(
        as_of=date.today(),
        holdings=[
            Holding(name="HDFC Bank Limited", kind=HoldingKind.STOCK,
                    asset_class=AssetClass.EQUITY, isin="INE040A01034",
                    units=100, nav=2000.0, value=200_000.0),
        ],
    )
    lt = lookthrough.look_through(p, funds)
    hdfc = [e for e in lt["top_exposures"] if e["isin"] == "INE040A01034"]
    assert len(hdfc) == 1
    assert hdfc[0]["value"] == pytest.approx(200_000.0)
    assert hdfc[0]["pct_of_portfolio"] == pytest.approx(100.0)


def test_report_includes_lookthrough_only_when_holdings_supplied(funds):
    from newfin import analytics, sample

    p = sample.build()
    assert "look_through" not in analytics.build_report(p)
    assert "look_through" in analytics.build_report(p, fund_holdings=funds)
