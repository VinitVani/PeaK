"""Synthetic portfolio so the analytics and advisor can be exercised before
real CAS PDFs arrive. Deliberately messy: allocation drift, an overweight
sleeve, a loss-making position, and a mix of SIP and lumpsum histories.
"""

from __future__ import annotations

from datetime import date, timedelta

from .models import AssetClass, Holding, HoldingKind, Portfolio, Txn, TxnKind

TODAY = date(2026, 7, 27)


def _sip(start: date, months: int, amount: float, nav_start: float,
         nav_growth: float) -> tuple[list[Txn], float]:
    """Monthly SIP with a NAV that compounds. Returns transactions and units."""
    txns, units, nav = [], 0.0, nav_start
    for i in range(months):
        d = start + timedelta(days=30 * i)
        if d > TODAY:
            break
        bought = amount / nav
        units += bought
        txns.append(Txn(date=d, kind=TxnKind.BUY, amount=amount, units=bought,
                        nav=round(nav, 4), description="SIP Purchase"))
        nav *= 1 + nav_growth
    return txns, units


def _lumpsum(when: date, amount: float, nav: float) -> tuple[list[Txn], float]:
    units = amount / nav
    return [Txn(date=when, kind=TxnKind.BUY, amount=amount, units=units,
                nav=nav, description="Purchase")], units


def build() -> Portfolio:
    holdings: list[Holding] = []

    # Equity MF — long-running SIP, healthy gain.
    txns, units = _sip(date(2021, 4, 5), 64, 15_000, 62.0, 0.0115)
    holdings.append(Holding(
        name="Parag Parikh Flexi Cap Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.EQUITY,
        isin="INF879O01027", amfi_code="122639", folio="12345678/90",
        source="sample", units=units, nav=128.45, value=units * 128.45,
        transactions=txns,
    ))

    # Small cap — later start, steeper ride. Drives concentration risk.
    txns, units = _sip(date(2023, 1, 10), 42, 20_000, 78.0, 0.0165)
    holdings.append(Holding(
        name="Nippon India Small Cap Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.EQUITY,
        isin="INF204K01XG4", amfi_code="118778", folio="44556677/11",
        source="sample", units=units, nav=182.30, value=units * 182.30,
        transactions=txns,
    ))

    # Index fund — lumpsum, modest.
    txns, units = _lumpsum(date(2022, 6, 15), 250_000, 148.0)
    holdings.append(Holding(
        name="UTI Nifty 50 Index Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.EQUITY,
        isin="INF789F1AUP4", amfi_code="120716", folio="99001122/33",
        source="sample", units=units, nav=213.60, value=units * 213.60,
        transactions=txns,
    ))

    # Debt — underweight vs target, which the drift report should flag.
    txns, units = _sip(date(2022, 9, 1), 40, 10_000, 32.5, 0.0055)
    holdings.append(Holding(
        name="ICICI Prudential Corporate Bond Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.DEBT,
        isin="INF109K01VQ1", amfi_code="120692", folio="55667788/22",
        source="sample", units=units, nav=39.85, value=units * 39.85,
        transactions=txns,
    ))

    # International — bought near a peak, currently underwater.
    txns, units = _lumpsum(date(2024, 11, 20), 180_000, 71.20)
    holdings.append(Holding(
        name="Motilal Oswal Nasdaq 100 FOF - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.INTERNATIONAL,
        isin="INF247L01AP3", amfi_code="145552", folio="33445566/77",
        source="sample", units=units, nav=64.10, value=units * 64.10,
        transactions=txns,
    ))

    # Gold.
    txns, units = _lumpsum(date(2023, 3, 8), 120_000, 18.40)
    holdings.append(Holding(
        name="Nippon India Gold Savings Fund - Direct Growth",
        kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.GOLD,
        isin="INF204K01XT7", amfi_code="118663", folio="77889900/44",
        source="sample", units=units, nav=31.75, value=units * 31.75,
        transactions=txns,
    ))

    # Direct equity from a demat CAS: holdings only, no transaction history.
    # These correctly get excluded from XIRR and reported as such.
    for name, symbol, isin, qty, price in [
        ("HDFC Bank Limited", "HDFCBANK", "INE040A01034", 120, 1_982.40),
        ("Infosys Limited", "INFY", "INE009A01021", 90, 1_547.85),
        ("Tata Motors Limited", "TATAMOTORS", "INE155A01022", 200, 712.30),
    ]:
        holdings.append(Holding(
            name=name, kind=HoldingKind.STOCK, asset_class=AssetClass.EQUITY,
            isin=isin, symbol=symbol, source="sample :: NSDL DEMAT",
            units=qty, nav=price, value=qty * price,
        ))

    return Portfolio(
        as_of=TODAY,
        holdings=holdings,
        investor_name="Sample Investor",
        sources=["sample"],
        warnings=["Synthetic data — not your real portfolio."],
    )
