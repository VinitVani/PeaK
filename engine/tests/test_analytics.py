"""Tests for the money-critical maths. If XIRR or FIFO lot matching is wrong,
every downstream number and every word of AI commentary is wrong with it.
"""

from datetime import date, timedelta

import pytest

from newfin.analytics import (
    _fifo_open_lots,
    allocation_drift,
    holding_xirr,
    portfolio_xirr,
    tax_positions,
    xirr,
)
from newfin.models import (
    AssetClass,
    Holding,
    HoldingKind,
    Portfolio,
    Txn,
    TxnKind,
)


# --- XIRR --------------------------------------------------------------------


def test_xirr_simple_one_year_ten_percent():
    """₹1,000 in, ₹1,100 out exactly a year later == 10%."""
    flows = [(date(2024, 1, 1), -1000.0), (date(2024, 12, 31), 1100.0)]
    assert xirr(flows) == pytest.approx(0.10, abs=1e-3)


def test_xirr_doubling_over_two_years():
    """2x over 2 years is ~41.4% annualised, not 50%."""
    flows = [(date(2023, 1, 1), -1000.0), (date(2024, 12, 31), 2000.0)]
    assert xirr(flows) == pytest.approx(0.4142, abs=1e-3)


def test_xirr_loss_is_negative():
    flows = [(date(2024, 1, 1), -1000.0), (date(2024, 12, 31), 900.0)]
    result = xirr(flows)
    assert result is not None and result < 0


def test_xirr_monthly_sip_matches_flat_growth():
    """12 monthly SIPs into an instrument returning a known rate should
    recover approximately that rate — the classic case a naive
    (value/invested - 1) calculation gets badly wrong."""
    start = date(2024, 1, 1)
    monthly, annual_rate = 10_000.0, 0.12
    flows, value = [], 0.0
    for i in range(12):
        when = start + timedelta(days=30 * i)
        flows.append((when, -monthly))
        years_invested = (365 - 30 * i) / 365
        value += monthly * ((1 + annual_rate) ** years_invested)
    flows.append((start + timedelta(days=365), value))

    assert xirr(flows) == pytest.approx(annual_rate, abs=5e-3)


def test_xirr_returns_none_without_sign_change():
    """All purchases, no exit and no terminal value — rate is undefined."""
    flows = [(date(2024, 1, 1), -1000.0), (date(2024, 6, 1), -1000.0)]
    assert xirr(flows) is None


def test_xirr_returns_none_for_single_flow():
    assert xirr([(date(2024, 1, 1), -1000.0)]) is None


def test_xirr_unordered_input_is_sorted():
    ordered = [(date(2024, 1, 1), -1000.0), (date(2024, 12, 31), 1100.0)]
    shuffled = list(reversed(ordered))
    assert xirr(shuffled) == pytest.approx(xirr(ordered), abs=1e-9)


# --- cashflow sign convention ------------------------------------------------


def test_dividend_reinvestment_is_not_a_cashflow():
    """Reinvested dividends buy units without money leaving or entering the
    investor's pocket. Counting them would inflate invested capital and
    understate XIRR."""
    t = Txn(date=date(2024, 1, 1), kind=TxnKind.OTHER, amount=500.0)
    assert t.signed_cashflow == 0.0
    assert not t.is_cashflow


def test_buy_is_outflow_sell_is_inflow():
    buy = Txn(date=date(2024, 1, 1), kind=TxnKind.BUY, amount=1000.0)
    sell = Txn(date=date(2024, 1, 1), kind=TxnKind.SELL, amount=1000.0)
    assert buy.signed_cashflow == -1000.0
    assert sell.signed_cashflow == 1000.0


# --- FIFO lot matching -------------------------------------------------------


def _holding_with(txns, nav=20.0, asset_class=AssetClass.EQUITY):
    units = sum(
        (t.units or 0) if t.kind == TxnKind.BUY else -(t.units or 0) for t in txns
    )
    return Holding(
        name="Test Fund", kind=HoldingKind.MUTUAL_FUND, asset_class=asset_class,
        isin="INTEST0001", units=units, nav=nav, value=units * nav,
        transactions=txns,
    )


def test_fifo_consumes_oldest_lot_first():
    h = _holding_with([
        Txn(date=date(2022, 1, 1), kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
        Txn(date=date(2023, 1, 1), kind=TxnKind.BUY, amount=2000.0, units=100.0, nav=20.0),
        Txn(date=date(2024, 1, 1), kind=TxnKind.SELL, amount=1500.0, units=100.0, nav=15.0),
    ])
    lots = _fifo_open_lots(h)
    assert len(lots) == 1
    assert lots[0].date == date(2023, 1, 1)
    assert lots[0].cost_per_unit == pytest.approx(20.0)


def test_fifo_partial_consumption_leaves_remainder():
    h = _holding_with([
        Txn(date=date(2022, 1, 1), kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
        Txn(date=date(2024, 1, 1), kind=TxnKind.SELL, amount=300.0, units=30.0, nav=10.0),
    ])
    lots = _fifo_open_lots(h)
    assert len(lots) == 1
    assert lots[0].units == pytest.approx(70.0)


# --- tax classification ------------------------------------------------------


def test_equity_lot_over_twelve_months_is_long_term():
    old = date.today() - timedelta(days=400)
    h = _holding_with([
        Txn(date=old, kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
    ], nav=15.0)
    p = Portfolio(as_of=date.today(), holdings=[h])

    pos = tax_positions(p)[0]
    assert pos.long_term_gain == pytest.approx(500.0)
    assert pos.short_term_gain == 0.0


def test_equity_lot_under_twelve_months_is_short_term():
    recent = date.today() - timedelta(days=100)
    h = _holding_with([
        Txn(date=recent, kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
    ], nav=15.0)
    p = Portfolio(as_of=date.today(), holdings=[h])

    pos = tax_positions(p)[0]
    assert pos.short_term_gain == pytest.approx(500.0)
    assert pos.long_term_gain == 0.0


def test_debt_needs_twenty_four_months_for_long_term():
    """A debt lot at 400 days is long-term under equity rules but still
    short-term under the 24-month non-equity rule."""
    old = date.today() - timedelta(days=400)
    h = _holding_with([
        Txn(date=old, kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
    ], nav=15.0, asset_class=AssetClass.DEBT)
    p = Portfolio(as_of=date.today(), holdings=[h])

    pos = tax_positions(p)[0]
    assert pos.short_term_gain == pytest.approx(500.0)
    assert pos.long_term_gain == 0.0


def test_lot_approaching_long_term_is_flagged():
    almost = date.today() - timedelta(days=330)  # ~35 days short of 12 months
    h = _holding_with([
        Txn(date=almost, kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
    ], nav=15.0)
    p = Portfolio(as_of=date.today(), holdings=[h])

    pos = tax_positions(p)[0]
    assert len(pos.lots_pending_long_term) == 1


# --- portfolio level ---------------------------------------------------------


def test_portfolio_xirr_reports_excluded_value():
    """Demat holdings have no transaction history and must be excluded from
    XIRR — and that exclusion has to be visible, not silent."""
    with_history = _holding_with([
        Txn(date=date(2024, 1, 1), kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
    ], nav=15.0)
    snapshot_only = Holding(
        name="HDFC Bank", kind=HoldingKind.STOCK, asset_class=AssetClass.EQUITY,
        isin="INE040A01034", units=10, nav=1500.0, value=15_000.0,
    )
    p = Portfolio(as_of=date.today(), holdings=[with_history, snapshot_only])

    rate, covered, excluded = portfolio_xirr(p)
    assert rate is not None
    assert covered == pytest.approx(1500.0)
    assert excluded == pytest.approx(15_000.0)


def test_allocation_drift_flags_band_breach():
    equity = Holding(name="Eq", kind=HoldingKind.MUTUAL_FUND,
                     asset_class=AssetClass.EQUITY, value=90.0, units=1)
    debt = Holding(name="Db", kind=HoldingKind.MUTUAL_FUND,
                   asset_class=AssetClass.DEBT, value=10.0, units=1)
    p = Portfolio(as_of=date.today(), holdings=[equity, debt])

    rows = {d.asset_class: d for d in allocation_drift(p)}
    assert rows["equity"].actual_pct == pytest.approx(90.0)
    assert rows["equity"].breached          # 90% vs 65% target
    assert rows["equity"].rebalance_amount > 0   # overweight -> sell
    assert rows["debt"].rebalance_amount < 0     # underweight -> buy


def test_demat_holding_reports_unknown_cost_not_zero():
    """Regression: a demat snapshot has no purchase history. Treating its cost
    basis as zero reported the whole position value as profit and inflated
    portfolio return."""
    demat = Holding(
        name="HDFC Bank", kind=HoldingKind.STOCK, asset_class=AssetClass.EQUITY,
        isin="INE040A01034", units=120, nav=1982.40, value=237_888.0,
    )
    assert demat.cost_basis is None
    assert demat.unrealised_pnl is None


def test_portfolio_return_excludes_holdings_without_cost_basis():
    tracked = _holding_with([
        Txn(date=date(2024, 1, 1), kind=TxnKind.BUY, amount=1000.0, units=100.0, nav=10.0),
    ], nav=15.0)  # ₹1,000 in, worth ₹1,500
    demat = Holding(
        name="Infosys", kind=HoldingKind.STOCK, asset_class=AssetClass.EQUITY,
        units=10, nav=1500.0, value=15_000.0,
    )
    p = Portfolio(as_of=date.today(), holdings=[tracked, demat])

    assert p.total_value == pytest.approx(16_500.0)
    assert p.total_invested == pytest.approx(1_000.0)
    assert p.value_without_cost_basis == pytest.approx(15_000.0)
    # P&L is ₹500 on the tracked sleeve — not ₹15,500.
    assert p.unrealised_pnl == pytest.approx(500.0)


def test_holding_without_value_yields_no_xirr():
    h = Holding(name="Empty", kind=HoldingKind.MUTUAL_FUND, units=0, value=0.0)
    assert holding_xirr(h, date.today()) is None
