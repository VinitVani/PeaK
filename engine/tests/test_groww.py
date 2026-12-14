"""Groww mutual fund order history import.

The fixture reproduces the layout of a real Groww export (title rows, header on
row 12, two blank rows, every cell stored as text) with made-up funds and
numbers. No real statement is used or needed.
"""

from __future__ import annotations

from datetime import date, timedelta

import openpyxl
import pytest

from newfin import analytics, groww
from newfin.models import AssetClass, HoldingKind, TxnKind

FILENAME = "Mutual_Funds_Order_History_01-04-2024_12-12-2026.xlsx"

# (scheme, type, units, nav, amount, date)
ROWS = [
    ("Alpha Flexi Cap Fund Direct Growth", "PURCHASE", "10.00", "100.00", "1,000", "05 Apr 2024"),
    ("Alpha Flexi Cap Fund Direct Growth", "PURCHASE", "9.09", "110.00", "1,000", "06 May 2024"),
    ("Alpha Flexi Cap Fund Direct Growth", "PURCHASE", "8.33", "120.00", "1,000", "05 Jun 2024"),
    ("Beta Liquid Fund Direct Growth", "PURCHASE", "4.00", "2500.00", "10,000", "10 Apr 2024"),
    ("Beta Liquid Fund Direct Growth", "REDEEM", "4.00", "2600.00", "10,400", "10 Oct 2024"),
    ("Gamma Gold ETF FoF Direct Growth", "PURCHASE", "50.00", "20.00", "1,000", "15 Jul 2024"),
]


def write_groww_xlsx(path, rows=ROWS, header=None, blank_cells=None):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Transactions"
    ws.cell(3, 1, "Mutual Funds Order History")
    for r, label in zip(range(4, 7), ("Name", "Mobile", "Period")):
        ws.cell(r, 1, label)
        ws.cell(r, 2, "redacted")
    ws.cell(10, 1, "Transactions")
    for c, label in enumerate(header or groww.COLUMNS, start=1):
        ws.cell(12, c, label)
    for r, row in enumerate(rows, start=15):
        for c, value in enumerate(row, start=1):
            ws.cell(r, c, value)
    wb.save(path)
    return path


@pytest.fixture
def statement(tmp_path):
    return write_groww_xlsx(tmp_path / FILENAME)


def holding(portfolio, name):
    return next(h for h in portfolio.holdings if h.name.startswith(name))


# --- parsing --------------------------------------------------------------------


def test_one_holding_per_scheme(statement):
    p = groww.parse_order_history(statement)
    assert sorted(h.name for h in p.holdings) == sorted({r[0] for r in ROWS})
    assert all(h.kind == HoldingKind.MUTUAL_FUND for h in p.holdings)


def test_units_net_purchases_against_redemptions(statement):
    p = groww.parse_order_history(statement)
    assert holding(p, "Alpha").units == pytest.approx(27.42)
    assert holding(p, "Beta").units == 0.0          # fully redeemed
    assert holding(p, "Gamma").units == pytest.approx(50.0)


def test_transactions_keep_amounts_positive_with_direction_in_kind(statement):
    beta = holding(groww.parse_order_history(statement), "Beta")
    kinds = [(t.kind, t.amount) for t in beta.transactions]
    assert kinds == [(TxnKind.BUY, 10_000.0), (TxnKind.SELL, 10_400.0)]


def test_amounts_with_thousands_separators_and_text_dates(statement):
    alpha = holding(groww.parse_order_history(statement), "Alpha")
    first = alpha.transactions[0]
    assert first.amount == 1000.0
    assert first.date == date(2024, 4, 5)
    assert first.nav == 100.0


def test_cost_basis_comes_from_transactions_not_zero(statement):
    p = groww.parse_order_history(statement)
    assert holding(p, "Alpha").cost_basis == pytest.approx(3000.0)


PARTIAL_SALE = [
    ("Delta Flexi Cap Fund Direct Growth", "PURCHASE", "10.00", "100.00", "1,000", "05 Apr 2024"),
    ("Delta Flexi Cap Fund Direct Growth", "PURCHASE", "10.00", "200.00", "2,000", "06 May 2024"),
    ("Delta Flexi Cap Fund Direct Growth", "REDEEM", "10.00", "300.00", "3,000", "05 Jun 2024"),
]


def test_cost_after_a_partial_sale_is_the_cost_of_what_is_left(tmp_path):
    """Selling the first 10 units leaves the 10 bought for 2,000. "Purchases minus sale
    proceeds" would call that holding free: 3,000 - 3,000 = 0."""
    path = tmp_path / FILENAME
    write_groww_xlsx(path, rows=PARTIAL_SALE)
    p = groww.parse_order_history(path)
    delta = holding(p, "Delta")
    assert delta.units == pytest.approx(10.0)
    assert delta.cost_basis == pytest.approx(2000.0)

    delta.amfi_code = "401"
    months = groww.monthly_positions(p, lambda _code: flat_history(300.0), date(2024, 7, 15))[0]["months"]
    by_month = {m["month"]: m for m in months}
    assert by_month["2024-05"]["invested"] == pytest.approx(3000.0)
    assert by_month["2024-06"]["invested"] == pytest.approx(2000.0)
    assert by_month["2024-06"]["value"] == pytest.approx(3000.0)


def test_a_fund_sold_at_a_loss_leaves_no_cost_behind(tmp_path):
    path = tmp_path / FILENAME
    write_groww_xlsx(path, rows=[
        ("Beta Liquid Fund Direct Growth", "PURCHASE", "4.00", "2500.00", "10,000", "10 Apr 2024"),
        ("Beta Liquid Fund Direct Growth", "REDEEM", "4.00", "2250.00", "9,000", "10 Oct 2024"),
    ])
    beta = holding(groww.parse_order_history(path), "Beta")
    assert beta.units == 0 and beta.cost_basis == 0.0


def test_value_uses_last_transaction_nav_until_refreshed(statement):
    alpha = holding(groww.parse_order_history(statement), "Alpha")
    assert alpha.nav == 120.0
    assert alpha.value == pytest.approx(27.42 * 120.0)


def test_asset_classes_from_scheme_names(statement):
    p = groww.parse_order_history(statement)
    assert holding(p, "Gamma").asset_class == AssetClass.GOLD
    assert holding(p, "Beta").asset_class == AssetClass.DEBT


def test_statement_dates_come_from_the_file_name(statement):
    p = groww.parse_order_history(statement)
    assert p.as_of == date(2026, 12, 12)
    assert any("covers orders from 01 Apr 2024" in w for w in p.warnings)
    assert any("rounds units and NAV" in w for w in p.warnings)


def test_report_builds_with_xirr_from_the_transactions(statement):
    report = analytics.build_report(groww.parse_order_history(statement))
    assert report["totals"]["value_inr"].startswith("₹")
    assert report["totals"]["portfolio_xirr_pct"] is not None


def test_header_found_by_name_not_position(tmp_path):
    path = tmp_path / FILENAME
    write_groww_xlsx(path)
    wb = openpyxl.load_workbook(path)
    wb.active.insert_rows(1, amount=3)             # Groww adds a banner
    wb.save(path)
    assert len(groww.parse_order_history(path).holdings) == 3


def test_unknown_transaction_type_is_refused_not_skipped(tmp_path):
    rows = ROWS + [("Alpha Flexi Cap Fund Direct Growth", "SWITCH IN", "1.00", "1.00", "1", "01 Jan 2025")]
    path = write_groww_xlsx(tmp_path / FILENAME, rows=rows)
    with pytest.raises(groww.GrowwFormatError, match="SWITCH IN"):
        groww.parse_order_history(path)


def test_a_file_without_the_expected_columns_is_refused(tmp_path):
    path = write_groww_xlsx(tmp_path / "other.xlsx",
                            header=("Fund", "Type", "Qty", "Price", "Value", "When"))
    with pytest.raises(groww.GrowwFormatError, match="No header row"):
        groww.parse_order_history(path)


def test_a_non_numeric_amount_names_the_row(tmp_path):
    rows = [("Alpha Flexi Cap Fund Direct Growth", "PURCHASE", "1.00", "1.00", "abc", "05 Apr 2024")]
    path = write_groww_xlsx(tmp_path / FILENAME, rows=rows)
    with pytest.raises(groww.GrowwFormatError, match="Row 15: Amount"):
        groww.parse_order_history(path)


def test_latest_statement_picks_the_latest_end_date(tmp_path):
    older = write_groww_xlsx(tmp_path / "Mutual_Funds_Order_History_01-04-2024_01-06-2026.xlsx")
    newer = write_groww_xlsx(tmp_path / FILENAME)
    assert older.exists()
    assert groww.latest_statement(tmp_path) == newer


# --- AMFI code resolution ---------------------------------------------------------


def alpha_history(navs_off_by: float = 0.0):
    return {date(2024, 4, 5): 100.0 + navs_off_by, date(2024, 5, 6): 110.0 + navs_off_by,
            date(2024, 6, 5): 120.0 + navs_off_by}


def make_fakes(histories: dict[str, dict], results: dict[str, list[dict]]):
    def search(query):
        for key, rows in results.items():
            if key.lower() in query.lower():
                return rows
        return []

    def history(code):
        return histories[code]

    return search, history


def test_resolution_picks_the_scheme_whose_navs_match(statement):
    p = groww.parse_order_history(statement)
    search, history = make_fakes(
        histories={
            "101": alpha_history(),                  # Direct Growth: matches
            "102": alpha_history(navs_off_by=-3.2),  # Regular Growth: lower NAVs
            "201": {date(2024, 4, 10): 2500.0, date(2024, 10, 10): 2600.0},
            "301": {date(2024, 7, 15): 20.0},
        },
        results={
            "Alpha": [{"schemeCode": 102, "schemeName": "Alpha Flexi Cap Fund - Regular Plan - Growth"},
                      {"schemeCode": 101, "schemeName": "Alpha Flexi Cap Fund - Direct Plan - Growth"}],
            "Beta": [{"schemeCode": 201, "schemeName": "Beta Liquid Fund - Direct Plan - Growth"}],
            "Gamma": [{"schemeCode": 301, "schemeName": "Gamma Gold ETF FoF - Direct Plan - Growth"}],
        },
    )
    mapping = groww.resolve_amfi_codes(p, search, history)
    assert holding(p, "Alpha").amfi_code == "101"
    assert mapping["Alpha Flexi Cap Fund Direct Growth"]["scheme_name"].endswith("Direct Plan - Growth")
    assert all(h.amfi_code for h in p.holdings)
    assert not any("Could not identify" in w for w in p.warnings)


def test_nav_applied_a_few_days_after_the_order_still_matches(statement):
    p = groww.parse_order_history(statement)
    shifted = {d + timedelta(days=2): v for d, v in alpha_history().items()}
    search, history = make_fakes({"101": shifted},
                                 {"Alpha": [{"schemeCode": 101, "schemeName": "Alpha"}]})
    groww.resolve_amfi_codes(p, search, history)
    assert holding(p, "Alpha").amfi_code == "101"


def test_two_matching_schemes_are_ambiguous_and_left_unresolved(statement):
    p = groww.parse_order_history(statement)
    search, history = make_fakes(
        {"101": alpha_history(), "999": alpha_history()},
        {"Alpha": [{"schemeCode": 101, "schemeName": "A"}, {"schemeCode": 999, "schemeName": "B"}]},
    )
    groww.resolve_amfi_codes(p, search, history)
    assert holding(p, "Alpha").amfi_code is None
    assert any("Could not identify" in w and "Alpha" in w for w in p.warnings)


def test_no_matching_nav_is_left_unresolved(statement):
    p = groww.parse_order_history(statement)
    search, history = make_fakes({"102": alpha_history(navs_off_by=-3.2)},
                                 {"Alpha": [{"schemeCode": 102, "schemeName": "Regular"}]})
    groww.resolve_amfi_codes(p, search, history)
    assert holding(p, "Alpha").amfi_code is None


def test_known_codes_are_reused_without_searching(statement):
    p = groww.parse_order_history(statement)

    def no_network(_):
        raise AssertionError("should not be called")

    known = {h.name: {"amfi_code": "1", "scheme_name": "x"} for h in p.holdings}
    mapping = groww.resolve_amfi_codes(p, no_network, no_network, known=known)
    assert all(h.amfi_code == "1" for h in p.holdings)
    assert mapping == known


def test_codes_round_trip_through_the_cache_file(tmp_path):
    path = tmp_path / "scheme_codes.json"
    mapping = {"Alpha Fund": {"amfi_code": "101", "scheme_name": "Alpha ₹"}}
    groww.save_codes(path, mapping)
    assert groww.load_codes(path) == mapping
    assert groww.load_codes(tmp_path / "missing.json") == {}


def test_a_failed_lookup_is_not_reported_as_no_match(statement):
    """A timeout leaves the fund unchecked; it must not look unidentifiable."""
    p = groww.parse_order_history(statement)

    def search(query):
        return [{"schemeCode": 101, "schemeName": "Alpha"}] if "Alpha" in query else []

    def history(code):
        raise TimeoutError("mfapi.in slow")

    groww.resolve_amfi_codes(p, search, history)
    assert holding(p, "Alpha").amfi_code is None
    assert any(w.startswith("mfapi.in did not respond") and "Alpha" in w for w in p.warnings)
    assert not any("Could not identify" in w and "Alpha" in w for w in p.warnings)


def test_a_single_match_is_not_accepted_when_another_candidate_went_unchecked(statement):
    p = groww.parse_order_history(statement)

    def search(query):
        if "Alpha" in query:
            return [{"schemeCode": 101, "schemeName": "A"}, {"schemeCode": 999, "schemeName": "B"}]
        return []

    def history(code):
        if code == "999":
            raise TimeoutError("mfapi.in slow")
        return alpha_history()

    groww.resolve_amfi_codes(p, search, history)
    assert holding(p, "Alpha").amfi_code is None


# --- month-end positions ----------------------------------------------------------


def flat_history(nav: float):
    """A NAV of `nav` on every day from 2024 to 2027."""
    start = date(2024, 1, 1)
    return {start + timedelta(days=i): nav for i in range(365 * 3 + 30)}


def positions(statement, today=date(2024, 12, 15)):
    p = groww.parse_order_history(statement)
    codes = {"Alpha": "101", "Beta": "201", "Gamma": "301"}
    for h in p.holdings:
        h.amfi_code = next(c for k, c in codes.items() if h.name.startswith(k))
    navs = {"101": 130.0, "201": 2550.0, "301": 21.0}
    out = groww.monthly_positions(p, lambda code: flat_history(navs[code]), today)
    return {f["name"].split()[0]: f for f in out}


def test_month_end_units_and_invested_follow_the_transactions(statement):
    alpha = positions(statement)["Alpha"]
    by_month = {m["month"]: m for m in alpha["months"]}
    assert by_month["2024-04"]["units"] == pytest.approx(10.0)
    assert by_month["2024-05"]["units"] == pytest.approx(19.09)
    assert by_month["2024-05"]["invested"] == pytest.approx(2000.0)
    assert by_month["2024-06"]["units"] == pytest.approx(27.42)
    assert by_month["2024-06"]["value"] == pytest.approx(round(27.42 * 130.0, 2))


def test_every_month_until_today_is_present(statement):
    alpha = positions(statement)["Alpha"]
    months = [m["month"] for m in alpha["months"]]
    assert months[0] == "2024-04" and months[-1] == "2024-12"
    assert len(months) == 9
    assert alpha["held"] is True


def test_a_redeemed_fund_books_its_exit_month_then_stops(statement):
    beta = positions(statement)["Beta"]
    months = [m["month"] for m in beta["months"]]
    assert months[-1] == "2024-10"
    assert beta["months"][-1]["units"] == 0
    assert beta["months"][-1]["value"] == 0
    assert beta["months"][-1]["invested"] == 0
    assert beta["held"] is False


def test_a_fund_bought_again_after_redemption_reappears(tmp_path):
    rows = ROWS + [("Beta Liquid Fund Direct Growth", "PURCHASE", "2.00", "2600.00", "5,200", "05 Dec 2024")]
    path = write_groww_xlsx(tmp_path / FILENAME, rows=rows)
    beta = positions(path)["Beta"]
    months = [m["month"] for m in beta["months"]]
    assert "2024-11" not in months                  # not held in November
    assert months[-1] == "2024-12"
    assert beta["months"][-1]["units"] == pytest.approx(2.0)
    assert beta["held"] is True


def test_funds_without_a_code_are_left_out(statement):
    p = groww.parse_order_history(statement)
    assert groww.monthly_positions(p, lambda code: {}, date(2024, 12, 15)) == []


def test_months_helper_values_the_current_month_today():
    months = groww._months(date(2024, 11, 20), date(2025, 1, 10))
    assert months == [("2024-11", date(2024, 11, 30)), ("2024-12", date(2024, 12, 31)),
                      ("2025-01", date(2025, 1, 10))]
