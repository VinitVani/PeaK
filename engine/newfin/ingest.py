"""CAS PDF ingestion.

Two statement families, both handled by `casparser`:

  CAMS / KFintech  -> mutual fund folios WITH full transaction history.
                      This is what powers XIRR.
  NSDL / CDSL      -> demat snapshot: equities, MFs held in demat, bonds, NPS.
                      Holdings only, no transactions.

Load both and `Portfolio.merge` reconciles them on ISIN.
"""

from __future__ import annotations

from datetime import date, datetime
from pathlib import Path

from casparser import read_cas_pdf
from casparser.enums import TransactionType

from .models import AssetClass, Holding, HoldingKind, Portfolio, Txn, TxnKind

# casparser transaction types -> our normalized kinds.
_TXN_MAP: dict[TransactionType, TxnKind] = {
    TransactionType.PURCHASE: TxnKind.BUY,
    TransactionType.PURCHASE_SIP: TxnKind.BUY,
    TransactionType.GIFT_IN: TxnKind.BUY,
    TransactionType.REDEMPTION: TxnKind.SELL,
    TransactionType.GIFT_OUT: TxnKind.SELL,
    TransactionType.SWITCH_IN: TxnKind.SWITCH_IN,
    TransactionType.SWITCH_IN_MERGER: TxnKind.SWITCH_IN,
    TransactionType.SWITCH_OUT: TxnKind.SWITCH_OUT,
    TransactionType.SWITCH_OUT_MERGER: TxnKind.SWITCH_OUT,
    TransactionType.DIVIDEND_PAYOUT: TxnKind.DIVIDEND,
    # Reinvested dividends buy units rather than paying out — not a cashflow
    # in or out of the investor's pocket, so it must not count in XIRR.
    TransactionType.DIVIDEND_REINVEST: TxnKind.OTHER,
    TransactionType.STT_TAX: TxnKind.TAX,
    TransactionType.STAMP_DUTY_TAX: TxnKind.TAX,
    TransactionType.TDS_TAX: TxnKind.TAX,
}

_EQUITY_WORDS = (
    "equity", "large cap", "largecap", "mid cap", "midcap", "small cap",
    "smallcap", "flexi cap", "flexicap", "multi cap", "multicap", "index",
    "nifty", "sensex", "elss", "tax saver", "value fund", "focused",
    "dividend yield", "contra", "bluechip", "blue chip",
)
_DEBT_WORDS = (
    "debt", "liquid", "gilt", "bond", "corporate bond", "credit risk",
    "money market", "overnight", "ultra short", "short duration",
    "low duration", "banking and psu", "psu debt", "income fund", "dynamic bond",
)
_HYBRID_WORDS = (
    "hybrid", "balanced", "asset allocation", "multi asset", "multi-asset",
    "arbitrage", "equity savings", "conservative",
)
_GOLD_WORDS = ("gold", "silver", "precious metal", "commodit")
_INTL_WORDS = (
    "international", "global", "us equity", "nasdaq", "s&p 500", "world",
    "overseas", "emerging market", "china", "greater china", "europe", "japan",
)


def classify(name: str, declared_type: str | None = None) -> AssetClass:
    """Bucket a scheme into an asset class.

    Trusts the registrar's declared type when it is usable, else falls back to
    keyword matching on the scheme name. Order matters: 'international' and
    'gold' are checked before 'equity' because an international equity fund
    should land in the international sleeve, not the domestic equity one.
    """
    text = f"{declared_type or ''} {name}".lower()

    if any(w in text for w in _GOLD_WORDS):
        return AssetClass.GOLD
    if any(w in text for w in _INTL_WORDS):
        return AssetClass.INTERNATIONAL
    if any(w in text for w in _HYBRID_WORDS):
        return AssetClass.HYBRID
    if any(w in text for w in _DEBT_WORDS):
        return AssetClass.DEBT
    if any(w in text for w in _EQUITY_WORDS):
        return AssetClass.EQUITY
    return AssetClass.OTHER


def _as_date(value) -> date:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    for fmt in ("%Y-%m-%d", "%d-%b-%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(str(value), fmt).date()
        except ValueError:
            continue
    return date.today()


def _f(value, default: float = 0.0) -> float:
    """Decimal | None -> float, because Decimal and float don't mix in math."""
    return default if value is None else float(value)


def _from_cams(data, source: str) -> Portfolio:
    """CAMS / KFintech: mutual funds with transaction history."""
    holdings: list[Holding] = []

    for folio in data.folios:
        for scheme in folio.schemes:
            txns = []
            for t in scheme.transactions:
                kind = _TXN_MAP.get(t.type, TxnKind.OTHER)
                txns.append(
                    Txn(
                        date=_as_date(t.date),
                        kind=kind,
                        amount=abs(_f(t.amount)),
                        units=_f(t.units, None) if t.units is not None else None,
                        nav=_f(t.nav, None) if t.nav is not None else None,
                        description=t.description or "",
                    )
                )

            val = scheme.valuation
            holdings.append(
                Holding(
                    name=scheme.scheme,
                    kind=HoldingKind.MUTUAL_FUND,
                    asset_class=classify(scheme.scheme, scheme.type),
                    isin=scheme.isin,
                    amfi_code=scheme.amfi,
                    folio=folio.folio,
                    source=source,
                    units=_f(scheme.close),
                    nav=_f(val.nav) if val else None,
                    value=_f(val.value) if val else 0.0,
                    invested=_f(val.cost, None) if val and val.cost is not None else None,
                    transactions=txns,
                )
            )

    return Portfolio(
        as_of=_as_date(data.statement_period.to),
        holdings=holdings,
        investor_name=data.investor_info.name if data.investor_info else "",
        sources=[source],
        warnings=list(data.parse_warnings or []),
    )


def _from_nsdl(data, source: str) -> Portfolio:
    """NSDL / CDSL: demat snapshot — equities, MFs, bonds, NPS. No history."""
    holdings: list[Holding] = []

    for account in data.accounts:
        tag = f"{account.name} ({account.type})"

        for eq in account.equities:
            holdings.append(
                Holding(
                    name=eq.name or eq.isin,
                    kind=HoldingKind.STOCK,
                    asset_class=AssetClass.EQUITY,
                    isin=eq.isin,
                    symbol=eq.symbol,
                    source=f"{source} :: {tag}",
                    units=_f(eq.num_shares),
                    nav=_f(eq.price),
                    value=_f(eq.value),
                )
            )

        for mf in account.mutual_funds:
            holdings.append(
                Holding(
                    name=mf.name or mf.isin,
                    kind=HoldingKind.MUTUAL_FUND,
                    asset_class=classify(mf.name or "", mf.type),
                    isin=mf.isin,
                    amfi_code=mf.amfi,
                    folio=mf.folio,
                    source=f"{source} :: {tag}",
                    units=_f(mf.balance),
                    nav=_f(mf.nav),
                    value=_f(mf.value),
                    invested=_f(mf.total_cost, None) if mf.total_cost is not None else None,
                )
            )

        for bond in account.bonds:
            holdings.append(
                Holding(
                    name=bond.name or bond.isin,
                    kind=HoldingKind.BOND,
                    asset_class=AssetClass.DEBT,
                    isin=bond.isin,
                    source=f"{source} :: {tag}",
                    units=_f(bond.num_bonds),
                    value=_f(bond.value),
                )
            )

    if data.nps:
        for scheme in data.nps.schemes:
            holdings.append(
                Holding(
                    name=scheme.scheme,
                    kind=HoldingKind.NPS,
                    asset_class=classify(scheme.scheme, scheme.asset_class),
                    source=f"{source} :: NPS",
                    units=_f(scheme.units),
                    nav=_f(scheme.nav),
                    value=_f(scheme.value),
                )
            )

    return Portfolio(
        as_of=_as_date(data.statement_period.to),
        holdings=holdings,
        investor_name=data.investor_info.name if data.investor_info else "",
        sources=[source],
        warnings=list(data.parse_warnings or []),
    )


def load_cas(path: str | Path, password: str) -> Portfolio:
    """Parse one CAS PDF into a normalized Portfolio."""
    path = Path(path)
    data = read_cas_pdf(str(path), password)
    # NSDL/CDSL statements expose `accounts`; CAMS/KFin expose `folios`.
    if hasattr(data, "accounts"):
        return _from_nsdl(data, path.name)
    return _from_cams(data, path.name)


def load_all(directory: str | Path, password: str) -> Portfolio:
    """Parse every CAS PDF in a directory and reconcile them into one view."""
    directory = Path(directory)
    pdfs = sorted(directory.glob("*.pdf"))
    if not pdfs:
        raise FileNotFoundError(
            f"No CAS PDFs in {directory}. Drop your NSDL/CDSL and CAMS/KFintech "
            f"statements there, or run `newfin demo` to explore with sample data."
        )

    combined: Portfolio | None = None
    for pdf in pdfs:
        try:
            parsed = load_cas(pdf, password)
        except Exception as exc:  # one bad PDF shouldn't sink the whole run
            if combined is None:
                combined = Portfolio(as_of=date.today())
            combined.warnings.append(f"{pdf.name}: {type(exc).__name__}: {exc}")
            continue
        if combined is None:
            combined = parsed
        else:
            combined.merge(parsed)

    assert combined is not None
    return combined
