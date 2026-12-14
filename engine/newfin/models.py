"""Normalized domain model.

CAS PDFs come in four dialects (CAMS, KFintech, NSDL, CDSL) with different
shapes. Everything downstream of `ingest` works on the types here instead, so
analytics never has to care which registrar a holding came from.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from enum import Enum


class AssetClass(str, Enum):
    EQUITY = "equity"
    DEBT = "debt"
    HYBRID = "hybrid"
    GOLD = "gold"
    INTERNATIONAL = "international"
    CASH = "cash"
    OTHER = "other"


class HoldingKind(str, Enum):
    MUTUAL_FUND = "mutual_fund"
    STOCK = "stock"
    BOND = "bond"
    NPS = "nps"


class TxnKind(str, Enum):
    BUY = "buy"
    SELL = "sell"
    DIVIDEND = "dividend"
    # Switches move money between schemes; each leg is a real cashflow for the
    # scheme it touches, but nets to zero at portfolio level.
    SWITCH_IN = "switch_in"
    SWITCH_OUT = "switch_out"
    TAX = "tax"
    OTHER = "other"


#: Kinds that represent the investor putting money in.
INFLOW_KINDS = {TxnKind.BUY, TxnKind.SWITCH_IN}
#: Kinds that represent the investor taking money out.
OUTFLOW_KINDS = {TxnKind.SELL, TxnKind.SWITCH_OUT, TxnKind.DIVIDEND}


@dataclass
class Txn:
    """A single transaction in a scheme.

    `amount` is always stored as a positive rupee magnitude. Direction lives in
    `kind`, and `signed_cashflow` applies the sign convention needed for XIRR
    (negative = money leaving the investor's pocket).
    """

    date: date
    kind: TxnKind
    amount: float
    units: float | None = None
    nav: float | None = None
    description: str = ""

    @property
    def signed_cashflow(self) -> float:
        if self.kind in INFLOW_KINDS:
            return -abs(self.amount)
        if self.kind in OUTFLOW_KINDS:
            return abs(self.amount)
        return 0.0  # taxes/misc are already netted into unit prices

    @property
    def is_cashflow(self) -> bool:
        return self.kind in INFLOW_KINDS or self.kind in OUTFLOW_KINDS


def fifo_cost(transactions: list[Txn], until: date | None = None) -> tuple[float, float] | None:
    """(units still held, what those units cost) under first-in-first-out.

    A sale uses up the oldest purchases first, which is how Indian capital gains
    and every broker's "invested" figure work. Cost is the rupees actually paid,
    so with no sales it equals the sum of purchases exactly.

    Returns None when a purchase or sale has no unit count: lots cannot be
    built, and the caller must not guess.
    """
    lots: list[list[float]] = []  # [units, cost per unit]
    for t in sorted(transactions, key=lambda x: x.date):
        if until is not None and t.date > until:
            break
        if t.kind in INFLOW_KINDS:
            if not t.units:
                return None
            lots.append([abs(t.units), abs(t.amount) / abs(t.units)])
        elif t.kind in (TxnKind.SELL, TxnKind.SWITCH_OUT):
            if not t.units:
                return None
            left = abs(t.units)
            while left > 1e-9 and lots:
                take = min(left, lots[0][0])
                lots[0][0] -= take
                left -= take
                if lots[0][0] <= 1e-9:
                    lots.pop(0)
    return sum(u for u, _ in lots), sum(u * c for u, c in lots)


@dataclass
class Holding:
    """One position — a mutual fund scheme, a stock, a bond, or an NPS scheme."""

    name: str
    kind: HoldingKind
    asset_class: AssetClass = AssetClass.OTHER

    isin: str | None = None
    amfi_code: str | None = None
    symbol: str | None = None  # NSE/BSE ticker, for equities
    folio: str | None = None
    source: str = ""  # which CAS file / registrar this came from

    units: float = 0.0
    # Valuation as stated in the CAS. `market` refreshes these to live figures.
    nav: float | None = None
    value: float = 0.0
    invested: float | None = None  # cost basis, when the registrar reports it

    transactions: list[Txn] = field(default_factory=list)

    @property
    def key(self) -> str:
        """Stable identity for dedup across CAS files. ISIN when available."""
        return self.isin or f"{self.kind.value}:{self.name}".upper()

    @property
    def cost_basis(self) -> float | None:
        """Invested amount, or None when genuinely unknown.

        Returning None rather than 0.0 matters: NSDL/CDSL demat statements
        report holdings without any purchase history, and treating that as a
        zero cost basis would report the entire position value as profit.
        """
        if self.invested is not None:
            return self.invested
        if not self.transactions:
            return None
        # The cost of the units still held. "Purchases minus sale proceeds" is
        # not a cost: selling half of a fund that has doubled would leave a
        # holding that appears to have cost nothing.
        fifo = fifo_cost(self.transactions)
        if fifo is not None:
            return fifo[1] if self.units > 0 else 0.0
        # No unit counts to build lots from: fall back to net money put in.
        net = 0.0
        for t in self.transactions:
            if t.kind in INFLOW_KINDS:
                net += abs(t.amount)
            elif t.kind in {TxnKind.SELL, TxnKind.SWITCH_OUT}:
                net -= abs(t.amount)
        return max(net, 0.0)

    @property
    def unrealised_pnl(self) -> float | None:
        basis = self.cost_basis
        return None if basis is None else self.value - basis

    @property
    def has_transaction_history(self) -> bool:
        """NSDL/CDSL statements are holdings snapshots with no transactions;
        only CAMS/KFin DETAILED statements carry history. XIRR needs history."""
        return any(t.is_cashflow for t in self.transactions)


@dataclass
class Portfolio:
    as_of: date
    holdings: list[Holding] = field(default_factory=list)
    investor_name: str = ""
    sources: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def total_value(self) -> float:
        return sum(h.value for h in self.holdings)

    @property
    def total_invested(self) -> float:
        """Cost basis of holdings where it is known."""
        return sum(h.cost_basis or 0.0 for h in self.holdings
                   if h.cost_basis is not None)

    @property
    def value_with_known_cost(self) -> float:
        return sum(h.value for h in self.holdings if h.cost_basis is not None)

    @property
    def value_without_cost_basis(self) -> float:
        """Value of holdings we cannot compute P&L for — demat snapshots."""
        return sum(h.value for h in self.holdings if h.cost_basis is None)

    @property
    def unrealised_pnl(self) -> float:
        """P&L over the subset of the book with a known cost basis. Compare
        against `value_with_known_cost`, not `total_value`."""
        return self.value_with_known_cost - self.total_invested

    def by_asset_class(self) -> dict[AssetClass, float]:
        out: dict[AssetClass, float] = {}
        for h in self.holdings:
            out[h.asset_class] = out.get(h.asset_class, 0.0) + h.value
        return out

    def merge(self, other: Portfolio) -> None:
        """Fold another CAS file's holdings in, deduping on ISIN.

        A scheme can appear in both an NSDL statement (as a holding snapshot)
        and a CAMS statement (with full transaction history). Keep the richer
        record: whichever side has transactions wins, and we take the more
        recent valuation.
        """
        index = {h.key: h for h in self.holdings}
        for incoming in other.holdings:
            existing = index.get(incoming.key)
            if existing is None:
                self.holdings.append(incoming)
                index[incoming.key] = incoming
                continue

            if incoming.has_transaction_history and not existing.has_transaction_history:
                incoming.value = incoming.value or existing.value
                self.holdings[self.holdings.index(existing)] = incoming
                index[incoming.key] = incoming
            elif not existing.invested and incoming.invested:
                existing.invested = incoming.invested

        self.sources.extend(other.sources)
        self.warnings.extend(other.warnings)
        self.as_of = max(self.as_of, other.as_of)
