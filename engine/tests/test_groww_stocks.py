"""Groww stock reports: order history + holdings statement.

Synthetic files reproduce Groww's layout (title rows, header on row 6 for orders
and row 11 for holdings, numbers as numbers, execution time as text). Yahoo is
replaced by fakes, so nothing here touches the network.
"""

from __future__ import annotations

from datetime import date, timedelta

import openpyxl
import pytest

from newfin import groww, groww_stocks
from newfin.models import TxnKind

ORDERS_FILE = "Stocks_Order_History_0000000000_01-04-2024_11-12-2026.xlsx"
HOLDINGS_FILE = "Stocks_Holdings_Statement_0000000000_11-12-2026.xlsx"

# Stock name, Symbol, ISIN, Type, Quantity, Value, Exchange, Order id, Execution, Status
ORDERS = [
    ("BONUSCO LTD", "BONUS", "INE000A01011", "BUY", 10, 10000.0, "NSE", "1", "05-04-2024 10:15 AM", "Executed"),
    ("BONUSCO LTD", "BONUS", "INE000A01011", "BUY", 5, 6000.0, "NSE", "2", "05-06-2024 11:00 AM", "Executed"),
    ("PARENT LTD", "PARENT", "INE000B01011", "BUY", 100, 50000.0, "NSE", "3", "10-05-2024 09:30 AM", "Executed"),
    ("TRADER LTD", "TRADE", "INE000C01011", "BUY", 10, 1000.0, "BSE", "4", "01-07-2024 10:00 AM", "Executed"),
    ("TRADER LTD", "TRADE", "INE000C01011", "BUY", 10, 2000.0, "BSE", "5", "01-08-2024 10:00 AM", "Executed"),
    ("TRADER LTD", "TRADE", "INE000C01011", "SELL", 15, 3000.0, "BSE", "6", "01-09-2024 10:00 AM", "Executed"),
    ("CLOSED LTD", "SHUT", "INE000D01011", "BUY", 4, 400.0, "NSE", "7", "01-07-2024 10:00 AM", "Executed"),
    ("CLOSED LTD", "SHUT", "INE000D01011", "SELL", 4, 480.0, "NSE", "8", "01-10-2024 10:00 AM", "Executed"),
    ("CLOSED LTD", "SHUT", "INE000D01011", "BUY", 9, 900.0, "NSE", "9", "02-10-2024 10:00 AM", "Cancelled"),
]

# Stock Name, ISIN, Quantity, Average buy price, Buy value, Closing price, Closing value, P&L
HOLDINGS = [
    ("BONUSCO LTD", "INE000A01011", 30, 16000 / 30, 16000.0, 600.0, 18000.0, 2000.0),
    ("PARENT LTD", "INE000B01011", 100, 350.0, 35000.0, 400.0, 40000.0, 5000.0),
    ("TRADER LTD", "INE000C01011", 5, 200.0, 1000.0, 210.0, 1050.0, 50.0),
    ("CHILD LTD", "INE000E01011", 100, 150.0, 15000.0, 180.0, 18000.0, 3000.0),
]

LISTED = date(2025, 11, 12)


def write_orders(path, rows=ORDERS):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.cell(1, 1, "Name"); ws.cell(1, 2, "redacted")
    ws.cell(2, 1, "Client code"); ws.cell(2, 2, "redacted")
    ws.cell(4, 1, "Order history")
    header = ("Stock name", "Symbol", "ISIN", "Type", "Quantity", "Value", "Exchange",
              "Exchange Order Id", "Execution date and time", "Order status")
    for c, label in enumerate(header, 1):
        ws.cell(6, c, label)
    for r, row in enumerate(rows, 7):
        for c, v in enumerate(row, 1):
            ws.cell(r, c, v)
    wb.save(path)
    return path


def write_holdings(path, rows=HOLDINGS):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.cell(1, 1, "Name"); ws.cell(1, 2, "redacted")
    ws.cell(4, 1, "Holdings statement")
    ws.cell(6, 1, "Summary")
    for r, label in zip((7, 8, 9), ("Invested Value", "Closing Value", "Unrealised P&L")):
        ws.cell(r, 1, label); ws.cell(r, 2, 0)
    header = ("Stock Name", "ISIN", "Quantity", "Average buy price", "Buy value",
              "Closing price", "Closing value", "Unrealised P&L")
    for c, label in enumerate(header, 1):
        ws.cell(11, c, label)
    for r, row in enumerate(rows, 12):
        for c, v in enumerate(row, 1):
            ws.cell(r, c, v)
    wb.save(path)
    return path


def daily(start: date, end: date, price: float) -> dict[date, float]:
    return {start + timedelta(days=i): price for i in range((end - start).days + 1)}


PRICES = {
    "BONUS.NS": 600.0, "PARENT.NS": 400.0, "TRADE.BO": 210.0, "SHUT.NS": 120.0, "CHILD.NS": 180.0,
}


def fake_history(ticker):
    start = LISTED if ticker == "CHILD.NS" else date(2024, 1, 1)
    return daily(start, date(2026, 12, 31), PRICES[ticker])


def fake_splits(ticker):
    return [(date(2024, 10, 28), 2.0)] if ticker == "BONUS.NS" else []


def fake_ticker(isin):
    return "CHILD.NS" if isin == "INE000E01011" else None


@pytest.fixture
def reports(tmp_path):
    write_orders(tmp_path / ORDERS_FILE)
    write_holdings(tmp_path / HOLDINGS_FILE)
    return tmp_path


def load(directory):
    return groww_stocks.load(directory, fake_splits, fake_ticker, fake_history)


def holding(result, name):
    return next(h for h in result.portfolio.holdings if h.name.startswith(name))


def test_bonus_issue_scales_earlier_orders(reports):
    bonus = holding(load(reports), "BONUSCO")
    assert bonus.units == pytest.approx(30)
    assert [t.units for t in bonus.transactions] == [20, 10]       # both before the ex-date
    assert sum(t.amount for t in bonus.transactions) == 16000.0      # cost unchanged


def test_fifo_after_a_partial_sale(reports):
    trader = holding(load(reports), "TRADER")
    assert trader.units == pytest.approx(5)
    units, cost = groww_stocks._fifo(trader.transactions)
    assert cost == pytest.approx(1000.0)                             # 5 left from the ₹200 lot


def test_closed_positions_and_cancelled_orders(reports):
    result = load(reports)
    closed = holding(result, "CLOSED")
    assert closed.units == 0
    assert len(closed.transactions) == 2                             # the cancelled buy is ignored
    assert any("not executed" in w for w in result.portfolio.warnings)


def test_bse_only_stocks_use_the_bse_ticker(reports):
    result = load(reports)
    assert result.tickers["INE000C01011"] == "TRADE.BO"
    assert result.tickers["INE000A01011"] == "BONUS.NS"


def test_shares_received_without_an_order(reports):
    result = load(reports)
    child = holding(result, "CHILD")
    assert child.units == 100 and child.invested == 15000.0
    assert child.transactions[0].kind == TxnKind.SWITCH_IN
    assert child.transactions[0].date == LISTED


def test_carved_out_cost_is_a_flow_between_parent_and_child(reports):
    """The child's cost left the parent on the listing day. Each holding's own return
    is then measured on what it really cost, and the pair nets to zero for the portfolio."""
    result = load(reports)
    child, parent = holding(result, "CHILD"), next(h for h in result.portfolio.holdings if h.isin == "INE000B01011")
    cost_in = child.transactions[0]
    cost_out = [t for t in parent.transactions if t.kind == TxnKind.SWITCH_OUT]
    assert cost_in.amount == 15000.0 and cost_in.signed_cashflow == -15000.0
    assert len(cost_out) == 1 and cost_out[0].date == LISTED and cost_out[0].signed_cashflow == 15000.0
    assert not cost_out[0].units                     # no shares left the parent
    assert parent.units == holding(result, parent.name.split()[0]).units


def test_demerger_cost_is_carved_out_of_the_parent(reports):
    result = load(reports)
    assert len(result.carve_outs) == 1
    c = result.carve_outs[0]
    assert (c.parent_isin, c.child_isin, c.amount, c.on) == ("INE000B01011", "INE000E01011", 15000.0, LISTED)
    assert not any("cost from orders differs" in w for w in result.portfolio.warnings)


def test_monthly_cost_moves_from_parent_to_child_and_total_is_unchanged(reports):
    result = load(reports)
    months = {f["name"].split()[0]: {m["month"]: m for m in f["months"]}
              for f in groww_stocks.monthly_positions(result, fake_history, date(2026, 12, 13))}
    assert months["PARENT"]["2025-10"]["invested"] == 50000.0
    assert months["PARENT"]["2025-11"]["invested"] == 35000.0
    assert "2025-10" not in months["CHILD"]
    assert months["CHILD"]["2025-11"]["invested"] == 15000.0
    assert months["PARENT"]["2025-11"]["invested"] + months["CHILD"]["2025-11"]["invested"] == 50000.0


def test_monthly_values_use_split_adjusted_units(reports):
    result = load(reports)
    bonus = next(f for f in groww_stocks.monthly_positions(result, fake_history, date(2026, 12, 13))
                 if f["name"].startswith("BONUSCO"))
    by_month = {m["month"]: m for m in bonus["months"]}
    assert by_month["2024-04"]["units"] == 20                        # 10 shares, in today's terms
    assert by_month["2024-04"]["value"] == pytest.approx(20 * 600.0)
    assert by_month["2024-06"]["units"] == 30


def test_a_closed_stock_books_its_exit_month(reports):
    result = load(reports)
    shut = next(f for f in groww_stocks.monthly_positions(result, fake_history, date(2026, 12, 13))
                if f["name"].startswith("CLOSED"))
    assert shut["months"][-1]["month"] == "2024-10"
    assert shut["months"][-1]["units"] == 0 and shut["held"] is False


def test_quantities_that_do_not_reconcile_are_refused(tmp_path):
    rows = [list(r) for r in HOLDINGS]
    rows[0][2] = 25                                                  # statement says 25, orders say 30
    write_orders(tmp_path / ORDERS_FILE)
    write_holdings(tmp_path / HOLDINGS_FILE, rows=rows)
    with pytest.raises(groww.GrowwFormatError, match="BONUSCO LTD"):
        load(tmp_path)


def test_both_reports_are_needed(tmp_path):
    write_orders(tmp_path / ORDERS_FILE)
    with pytest.raises(groww.GrowwFormatError, match="holdings statement"):
        load(tmp_path)


def test_no_reports_means_no_stocks(tmp_path):
    assert load(tmp_path) is None


def test_values_use_the_latest_close(reports):
    bonus = holding(load(reports), "BONUSCO")
    assert bonus.value == pytest.approx(30 * 600.0)


def test_mutual_fund_lookup_ignores_stock_files(reports):
    assert groww.latest_statement(reports) is None


def test_securities_without_a_market_price_are_left_out_and_named(tmp_path):
    bond_order = ("NFL-10.75%-31-12-27-PVT", 976325.0, "INE000F07011", "BUY", 3, 3000.0, "NSE", "10",
                  "15-06-2026 10:00 AM", "Executed")
    bond_held = ("NFL-10.75%-31-12-27-PVT", "INE000F07011", 3, 1000.0, 3000.0, 1000.0, 3000.0, 0.0)
    write_orders(tmp_path / ORDERS_FILE, rows=ORDERS + [bond_order])
    write_holdings(tmp_path / HOLDINGS_FILE, rows=HOLDINGS + [bond_held])

    def history(ticker):
        if ticker.startswith("976325"):
            raise LookupError("no such ticker")
        return fake_history(ticker)

    result = groww_stocks.load(tmp_path, fake_splits, fake_ticker, history)
    assert not any(h.isin == "INE000F07011" for h in result.portfolio.holdings)
    assert any("no market price" in w and "NFL-10.75%" in w for w in result.portfolio.warnings)


def test_numeric_symbols_are_kept_as_written():
    assert groww_stocks._symbol(976325.0) == "976325"
    assert groww_stocks._symbol(" RELIANCE ") == "RELIANCE"


def test_stocks_carry_every_symbol_they_are_known_by(tmp_path):
    rows = ORDERS + [("SBI NIFTY 50 ETF", "SETFNIF50", "INF200K01JB3", "BUY", 2, 500.0, "NSE", "11",
                      "01-11-2024 10:00 AM", "Executed")]
    write_orders(tmp_path / ORDERS_FILE, rows=rows)
    write_holdings(tmp_path / HOLDINGS_FILE, rows=HOLDINGS + [("SBI NIFTY 50 ETF", "INF200K01JB3", 2, 250.0, 500.0, 250.0, 500.0, 0.0)])

    def ticker(isin):
        return "SBINIFTY50.NS" if isin == "INF200K01JB3" else fake_ticker(isin)

    def history(t):
        return daily(date(2024, 1, 1), date(2026, 12, 31), 250.0) if t == "SBINIFTY50.NS" else fake_history(t)

    result = groww_stocks.load(tmp_path, fake_splits, ticker, history)
    etf = next(f for f in groww_stocks.monthly_positions(result, history, date(2026, 12, 13)) if f["name"].startswith("SBI"))
    assert etf["ticker"] == "SBINIFTY50.NS"
    assert etf["aliases"] == ["SBINIFTY50", "SETFNIF50"]
