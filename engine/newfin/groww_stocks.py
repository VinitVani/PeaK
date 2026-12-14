"""Groww stock reports -> Portfolio.

Two Groww exports are used together:

* **Stocks order history** (Stock name, Symbol, ISIN, Type, Quantity, Value,
  Exchange, Exchange Order Id, Execution date and time, Order status): every buy
  and sell with its date. This is the source of quantities and cash flows.
* **Stocks holdings statement** (Stock Name, ISIN, Quantity, Average buy price,
  Buy value, ...): what is held today. It is the cross-check, and the only
  record of shares that arrived without an order.

Corporate actions are what make the two disagree, and each is handled from data:

* **Splits and bonus issues** come from Yahoo Finance with their ex-dates. Order
  quantities before an ex-date are scaled by the ratio, so every quantity is in
  today's shares and matches Yahoo's split-adjusted prices.
* **Shares received without an order** (a demerger) are taken from the holdings
  statement at the cost Groww shows. When another holding's cost is short by
  that same amount, the cost is treated as carved out of it on the day the new
  shares started trading, so total cost is unchanged.

After those adjustments every quantity must reconcile with the holdings
statement; if one does not, the import is refused and the stock named.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import date, datetime
from pathlib import Path

from .classify import classify_listed
from .groww import GrowwFormatError, read_rows, statement_range
from .models import AssetClass, Holding, HoldingKind, Portfolio, Txn, TxnKind

SOURCE = "groww-stocks"
ORDERS_PREFIX = "Stocks_Order_History"
HOLDINGS_PREFIX = "Stocks_Holdings_Statement"

ORDER_COLUMNS = ("Stock name", "Symbol", "ISIN", "Type", "Quantity", "Value",
                 "Exchange", "Execution date and time", "Order status")
HOLDING_COLUMNS = ("Stock Name", "ISIN", "Quantity", "Average buy price", "Buy value")

#: Quantities are whole shares; anything closer than this is equal.
QTY_TOLERANCE = 1e-6
#: A carve-out matches when the parent's shortfall is within this share of the new cost.
CARVE_OUT_TOLERANCE = 0.02

SplitsFn = Callable[[str], list[tuple[date, float]]]
TickerFn = Callable[[str], "str | None"]
HistoryFn = Callable[[str], dict[date, float]]


@dataclass
class Order:
    when: datetime
    isin: str
    symbol: str
    name: str
    kind: TxnKind
    quantity: float
    value: float
    exchange: str


@dataclass
class Held:
    name: str
    quantity: float
    buy_value: float


@dataclass
class CarveOut:
    """Cost moved from `parent_isin` to a holding received without an order."""
    parent_isin: str
    child_isin: str
    on: date
    amount: float


@dataclass
class StockImport:
    portfolio: Portfolio
    #: Yahoo ticker per ISIN, e.g. "RELIANCE.NS".
    tickers: dict[str, str] = field(default_factory=dict)
    #: Every symbol a stock is known by (order symbols and the ticker), per ISIN, so a
    #: holding recorded under an exchange symbol still matches a renamed Yahoo ticker.
    aliases: dict[str, list[str]] = field(default_factory=dict)
    carve_outs: list[CarveOut] = field(default_factory=list)


def _number(value: object, column: str, row: int) -> float:
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).replace(",", "").replace("₹", "").strip())
    except ValueError:
        raise GrowwFormatError(f"Row {row}: {column} is not a number") from None


def _symbol(value: object) -> str:
    """Excel stores numeric scrip codes as floats (976325.0); keep them as written."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def _has_history(history: HistoryFn, ticker: str) -> bool:
    try:
        return bool(history(ticker))
    except Exception:  # noqa: BLE001 - an unknown ticker has no history
        return False


def parse_orders(path: str | Path) -> tuple[list[Order], int]:
    """Executed orders, and how many rows were skipped as not executed."""
    orders, skipped = [], 0
    for row, c in read_rows(path, ORDER_COLUMNS):
        if str(c["Order status"] or "").strip().lower() != "executed":
            skipped += 1          # cancelled or rejected: nothing changed hands
            continue
        raw_kind = str(c["Type"] or "").strip().upper()
        kind = {"BUY": TxnKind.BUY, "SELL": TxnKind.SELL}.get(raw_kind)
        if kind is None:
            raise GrowwFormatError(f"Row {row}: order type {raw_kind or '(blank)'!r} is not supported")
        try:
            when = datetime.strptime(str(c["Execution date and time"]).strip(), "%d-%m-%Y %I:%M %p")
        except ValueError:
            raise GrowwFormatError(f"Row {row}: execution date is not in a recognised format") from None
        orders.append(Order(
            when=when,
            isin=str(c["ISIN"]).strip(),
            symbol=_symbol(c["Symbol"]),
            name=str(c["Stock name"]).strip(),
            kind=kind,
            quantity=_number(c["Quantity"], "Quantity", row),
            value=_number(c["Value"], "Value", row),
            exchange=str(c["Exchange"] or "").strip().upper(),
        ))
    return sorted(orders, key=lambda o: o.when), skipped


def parse_holdings(path: str | Path) -> dict[str, Held]:
    held = {}
    for row, c in read_rows(path, HOLDING_COLUMNS):
        isin = str(c["ISIN"] or "").strip()
        if not isin:
            continue
        held[isin] = Held(
            name=str(c["Stock Name"]).strip(),
            quantity=_number(c["Quantity"], "Quantity", row),
            buy_value=_number(c["Buy value"], "Buy value", row),
        )
    return held


def _fifo(txns: list[Txn], until: date | None = None) -> tuple[float, float]:
    """(units, cost of remaining units) under FIFO, using txns dated <= until."""
    lots: list[list[float]] = []
    for t in txns:
        if until is not None and t.date > until:
            break
        if t.kind == TxnKind.BUY:
            lots.append([t.units or 0.0, (t.amount / t.units) if t.units else 0.0])
        elif t.kind == TxnKind.SWITCH_IN:
            lots.append([t.units or 0.0, 0.0])
        elif t.kind == TxnKind.SELL:
            left = t.units or 0.0
            while left > QTY_TOLERANCE and lots:
                take = min(left, lots[0][0])
                lots[0][0] -= take
                left -= take
                if lots[0][0] <= QTY_TOLERANCE:
                    lots.pop(0)
    units = sum(q for q, _ in lots)
    return units, sum(q * p for q, p in lots)


def build(orders: list[Order], held: dict[str, Held], splits: SplitsFn, ticker_for_isin: TickerFn,
          history: HistoryFn, as_of: date) -> StockImport:
    by_isin: dict[str, list[Order]] = {}
    for o in orders:
        by_isin.setdefault(o.isin, []).append(o)

    out = StockImport(portfolio=Portfolio(as_of=as_of))
    problems: list[str] = []
    fifo_cost: dict[str, float] = {}
    left_out: list[str] = []

    for isin, os_ in by_isin.items():
        latest = os_[-1]
        # The ISIN survives renames (a symbol may not); the order's symbol is the fallback.
        # NSE comes first: Yahoo's BSE series have gaps.
        bases = []
        found = ticker_for_isin(isin)
        if found:
            bases.append(found.rsplit(".", 1)[0])
        bases += [o.symbol for o in reversed(os_) if o.exchange == "NSE"] + [latest.symbol]
        candidates = list(dict.fromkeys(f"{b}{sfx}" for b in bases for sfx in (".NS", ".BO")))
        ticker = next((t for t in candidates if _has_history(history, t)), None)
        # Securities with no market price (privately placed bonds, NCDs) are left out:
        # they could only be valued by hand, and this app has no manual entry.
        if ticker is None:
            left_out.append(held[isin].name if isin in held else latest.name)
            continue
        symbol = ticker.rsplit(".", 1)[0]
        out.tickers[isin] = ticker
        out.aliases[isin] = sorted({symbol, *(o.symbol for o in os_)})
        events = sorted(splits(ticker))

        txns = []
        for o in os_:
            ratio = 1.0
            for ex_date, r in events:
                if o.when.date() < ex_date:
                    ratio *= r
            units = o.quantity * ratio
            txns.append(Txn(date=o.when.date(), kind=o.kind, amount=abs(o.value), units=units,
                            nav=abs(o.value) / units if units else None, description=o.kind.value.title()))

        units, cost = _fifo(txns)
        expected = held[isin].quantity if isin in held else 0.0
        if abs(units - expected) > QTY_TOLERANCE:
            problems.append(f"{latest.name}: orders add up to {units:g} shares after splits and bonuses, "
                            f"but the holdings statement shows {expected:g}")
        fifo_cost[isin] = cost
        name = held[isin].name if isin in held else latest.name
        out.portfolio.holdings.append(Holding(
            name=name, kind=HoldingKind.STOCK, asset_class=classify_listed(name), isin=isin,
            symbol=symbol, source=SOURCE, units=round(max(units, 0.0), 6),
            invested=held[isin].buy_value if isin in held else None, transactions=txns,
        ))

    # Shares held without any order: received through a corporate action.
    for isin, h in held.items():
        if isin in by_isin:
            continue
        ticker = ticker_for_isin(isin)
        if not ticker:
            problems.append(f"{h.name}: held but has no orders, and no ticker could be found for {isin}")
            continue
        out.tickers[isin] = ticker
        out.aliases[isin] = [ticker.rsplit(".", 1)[0]]
        series = history(ticker)
        listed = min(series) if series else as_of
        out.portfolio.holdings.append(Holding(
            name=h.name, kind=HoldingKind.STOCK, asset_class=classify_listed(h.name), isin=isin,
            symbol=ticker.rsplit(".", 1)[0], source=SOURCE, units=h.quantity, invested=h.buy_value,
            transactions=[Txn(date=listed, kind=TxnKind.SWITCH_IN, amount=0.0, units=h.quantity, nav=0.0,
                              description="Received without an order (e.g. a demerger)")],
        ))
        # Which holding's cost was reduced by this amount?
        parents = [p for p, c in fifo_cost.items()
                   if p in held and abs((c - held[p].buy_value) - h.buy_value) <= CARVE_OUT_TOLERANCE * h.buy_value]
        if len(parents) == 1:
            out.carve_outs.append(CarveOut(parent_isin=parents[0], child_isin=isin, on=listed, amount=h.buy_value))
            # The carved-out cost is money that left the parent and entered the new
            # shares, so each holding's own return is measured on what it really cost.
            # The two flows cancel at portfolio level.
            child = out.portfolio.holdings[-1]
            child.transactions[0].amount = h.buy_value
            parent = next(x for x in out.portfolio.holdings if x.isin == parents[0])
            parent.transactions.append(Txn(date=listed, kind=TxnKind.SWITCH_OUT, amount=h.buy_value, units=None,
                                           description=f"Cost carved out to {h.name}"))
            parent.transactions.sort(key=lambda t: t.date)
        else:
            out.portfolio.warnings.append(
                f"{h.name} arrived without an order; its cost could not be traced to another holding.")

    if problems:
        raise GrowwFormatError("The stock reports don't reconcile: " + "; ".join(problems))
    if left_out:
        out.portfolio.warnings.append(
            "Left out because they have no market price (e.g. privately placed bonds): " + "; ".join(sorted(set(left_out))))

    # Held stocks whose cost still differs from Groww's after carve-outs are reported, not hidden.
    carved = {c.parent_isin: c.amount for c in out.carve_outs}
    for isin, cost in fifo_cost.items():
        if isin in held and abs((cost - carved.get(isin, 0.0)) - held[isin].buy_value) > 0.005 * held[isin].buy_value + 1:
            out.portfolio.warnings.append(
                f"{held[isin].name}: cost from orders differs from Groww's by more than 0.5%; Groww's figure is used.")
    return out


def load(directory: str | Path, splits: SplitsFn, ticker_for_isin: TickerFn, history: HistoryFn) -> StockImport | None:
    """Both stock reports from a directory, or None when there are none."""
    from .groww import latest_statement

    orders_path = latest_statement(directory, ORDERS_PREFIX)
    holdings_path = latest_statement(directory, HOLDINGS_PREFIX)
    if orders_path is None and holdings_path is None:
        return None
    if orders_path is None or holdings_path is None:
        missing = "order history" if orders_path is None else "holdings statement"
        raise GrowwFormatError(f"Found one Groww stock report but not the {missing}; both are needed.")
    orders, skipped = parse_orders(orders_path)
    held = parse_holdings(holdings_path)
    _, end = statement_range(orders_path)
    result = build(orders, held, splits, ticker_for_isin, history, as_of=end or date.today())
    p = result.portfolio
    p.sources = [f"{SOURCE}:{orders_path.name}", f"{SOURCE}:{holdings_path.name}"]
    start, _ = statement_range(orders_path)
    if start:
        p.warnings.append(f"Stock orders cover {start:%d %b %Y} onwards; shares bought earlier would not reconcile.")
    if skipped:
        p.warnings.append(f"{skipped} stock order(s) were not executed and are ignored.")
    for h in p.holdings:
        series = history(result.tickers[h.isin]) if h.units > 0 else {}
        if series:
            last_day = max(series)
            h.nav = series[last_day]
            h.value = round(h.units * h.nav, 2)
    return result


def monthly_positions(result: StockImport, history: HistoryFn, today: date) -> list[dict]:
    """Each stock's shares, FIFO cost, close and value at every month end.

    Same shape as groww.monthly_positions, with kind "stock", the bare symbol and
    the ISIN. Cost carved out by a demerger leaves the parent from the day the new
    shares listed.
    """
    from .groww import UNIT_TOLERANCE, _months
    from .market import nav_on

    carved_from: dict[str, list[CarveOut]] = {}
    for c in result.carve_outs:
        carved_from.setdefault(c.parent_isin, []).append(c)

    out = []
    for h in result.portfolio.holdings:
        txns = sorted(h.transactions, key=lambda t: t.date)
        if not txns:
            continue
        series = history(result.tickers[h.isin])
        months = []
        held_before = False
        for month, when in _months(txns[0].date, today):
            units, cost = _fifo(txns, until=when)
            cost -= sum(c.amount for c in carved_from.get(h.isin, []) if c.on <= when)
            if any(t.kind == TxnKind.SWITCH_IN and t.date <= when for t in txns):
                cost += h.invested or 0.0
            if abs(units) < UNIT_TOLERANCE:
                units = 0.0
            if units == 0 and not held_before:
                continue
            priced = nav_on(series, when)
            if priced is None:
                if units > 0:
                    raise ValueError(f"No price within 10 days of {when} for {result.tickers[h.isin]}")
                price = 0.0
            else:
                price = priced[1]
            months.append({
                "month": month,
                "units": round(units, 6),
                "invested": round(max(cost, 0.0), 2) if units > 0 else 0.0,
                "nav": price,
                "value": round(units * price, 2),
            })
            held_before = units > 0
        out.append({
            "name": h.name,
            "kind": "stock",
            "symbol": h.symbol,
            "ticker": result.tickers[h.isin],
            "aliases": result.aliases.get(h.isin, [h.symbol]),
            "isin": h.isin,
            "asset_class": h.asset_class.value,
            "held": bool(months) and months[-1]["units"] > 0,
            "months": months,
        })
    return out
