"""Groww mutual fund order history -> Portfolio.

Groww's "Mutual Funds Order History" export is an .xlsx with a few title rows,
a header row (Scheme Name, Transaction Type, Units, NAV, Amount, Date) and one
row per order. Every cell is text: numbers carry thousands separators and dates
read like "05 Mar 2025".

Two limitations of the export shape everything below:

* **No scheme codes.** Funds appear by name only. `resolve_amfi_codes` finds
  each one's AMFI code and accepts a candidate only when that scheme's official
  NAV history matches the NAVs printed on the user's own transactions. Names
  are used to find candidates, never to decide between them.
* **Rounding.** Units and NAV are rounded to two decimals, so summed units can
  differ slightly from the Groww app. That is stated in the warnings.

The export also covers only the date range chosen when downloading it, so the
start date is reported: purchases before it are missing.
"""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path

from .classify import classify
from .models import Holding, HoldingKind, Portfolio, Txn, TxnKind

SOURCE = "groww"

COLUMNS = ("Scheme Name", "Transaction Type", "Units", "NAV", "Amount", "Date")

TXN_KINDS = {
    "PURCHASE": TxnKind.BUY,
    "REDEEM": TxnKind.SELL,
}

#: Units are rounded to 2 decimals in the export, so a fully redeemed scheme can
#: net to a few hundredths of a unit either side of zero.
UNIT_TOLERANCE = 0.05

_FILENAME_RANGE = re.compile(r"(\d{2}-\d{2}-\d{4})_(\d{2}-\d{2}-\d{4})")


class GrowwFormatError(ValueError):
    """The file is not a Groww order history this parser understands."""


@dataclass
class Statement:
    path: Path
    start: date | None
    end: date | None


def _number(text: object, column: str, row: int) -> float:
    cleaned = str(text if text is not None else "").replace(",", "").replace("₹", "").strip()
    try:
        return float(cleaned)
    except ValueError:
        raise GrowwFormatError(f"Row {row}: {column} is not a number") from None


def _date(text: object, row: int) -> date:
    if isinstance(text, datetime):
        return text.date()
    if isinstance(text, date):
        return text
    for fmt in ("%d %b %Y", "%d-%m-%Y", "%d/%m/%Y"):
        try:
            return datetime.strptime(str(text).strip(), fmt).date()
        except ValueError:
            continue
    raise GrowwFormatError(f"Row {row}: Date is not in a recognised format")


def statement_range(path: Path) -> tuple[date | None, date | None]:
    """The date range Groww writes into the file name, when present."""
    match = _FILENAME_RANGE.search(path.name)
    if not match:
        return None, None
    start, end = (datetime.strptime(s, "%d-%m-%Y").date() for s in match.groups())
    return start, end


def read_rows(path: str | Path, columns: tuple[str, ...] = COLUMNS) -> list[tuple[int, dict[str, object]]]:
    """Data rows as (spreadsheet row number, {column: value}).

    Finds the header row by its column names rather than by position, so a
    title row added or removed by Groww does not shift the parse.
    """
    import openpyxl
    import warnings

    with warnings.catch_warnings():
        # Groww's files carry no default style; openpyxl warns and copes.
        warnings.simplefilter("ignore", UserWarning)
        workbook = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = workbook.worksheets[0]
        rows = list(sheet.iter_rows(values_only=True))
    finally:
        workbook.close()

    header_at = None
    for index, row in enumerate(rows):
        labels = [str(v).strip() if v is not None else "" for v in row]
        if all(column in labels for column in columns):
            header_at = index
            positions = {column: labels.index(column) for column in columns}
            break
    if header_at is None:
        raise GrowwFormatError(
            "No header row with the columns " + ", ".join(columns) + ". "
            "Download the report from Groww's Reports page."
        )

    out = []
    for index, row in enumerate(rows[header_at + 1:], start=header_at + 2):
        cells = {c: (row[i] if i < len(row) else None) for c, i in positions.items()}
        if all(v is None or str(v).strip() == "" for v in cells.values()):
            continue
        out.append((index, cells))
    return out


def parse_order_history(path: str | Path) -> Portfolio:
    path = Path(path)
    start, end = statement_range(path)
    by_scheme: dict[str, list[Txn]] = {}

    for row, cells in read_rows(path):
        name = str(cells["Scheme Name"] or "").strip()
        if not name:
            raise GrowwFormatError(f"Row {row}: Scheme Name is empty")
        raw_kind = str(cells["Transaction Type"] or "").strip().upper()
        kind = TXN_KINDS.get(raw_kind)
        if kind is None:
            # Refuse rather than skip: a dropped transaction silently changes
            # units, cost basis and XIRR.
            raise GrowwFormatError(
                f"Row {row}: transaction type {raw_kind or '(blank)'!r} is not supported yet"
            )
        by_scheme.setdefault(name, []).append(Txn(
            date=_date(cells["Date"], row),
            kind=kind,
            amount=abs(_number(cells["Amount"], "Amount", row)),
            units=abs(_number(cells["Units"], "Units", row)),
            nav=_number(cells["NAV"], "NAV", row),
            description=raw_kind.title(),
        ))

    if not by_scheme:
        raise GrowwFormatError("The order history has no transactions")

    holdings = []
    for name, txns in by_scheme.items():
        txns.sort(key=lambda t: t.date)
        units = sum(t.units for t in txns if t.kind == TxnKind.BUY) \
            - sum(t.units for t in txns if t.kind == TxnKind.SELL)
        if abs(units) < UNIT_TOLERANCE:
            units = 0.0
        last_nav = txns[-1].nav
        holdings.append(Holding(
            name=name,
            kind=HoldingKind.MUTUAL_FUND,
            asset_class=classify(name),
            source=f"{SOURCE}:{path.name}",
            units=round(max(units, 0.0), 4),
            nav=last_nav,
            value=round(max(units, 0.0) * (last_nav or 0.0), 2),
            transactions=txns,
        ))

    last_txn = max(t.date for h in holdings for t in h.transactions)
    portfolio = Portfolio(
        as_of=end or last_txn,
        holdings=holdings,
        sources=[f"{SOURCE}:{path.name}"],
    )
    portfolio.warnings.append(
        "Groww rounds units and NAV to 2 decimals, so units may differ slightly "
        "from the Groww app."
    )
    if start:
        portfolio.warnings.append(
            f"This statement covers orders from {start:%d %b %Y}. If you invested on "
            "Groww before that date, download it again from your first investment."
        )
    portfolio.warnings.append(
        "Values use the NAV of each fund's last transaction until prices are refreshed."
    )
    return portfolio


#: Groww names its mutual fund export "Mutual_Funds_Order_History_<from>_<to>.xlsx".
STATEMENT_PREFIX = "Mutual_Funds_Order_History"


def latest_statement(directory: str | Path, prefix: str = STATEMENT_PREFIX) -> Path | None:
    """The most recent Groww export with this prefix, by the end date in its name."""
    files = [p for p in Path(directory).glob(f"{prefix}*.xlsx") if not p.name.startswith("~$")]
    if not files:
        return None

    def key(p: Path):
        start, end = statement_range(p)
        return (end or date.min, p.stat().st_mtime)

    return max(files, key=key)


# --- AMFI code resolution ------------------------------------------------------

SearchFn = Callable[[str], list[dict]]
HistoryFn = Callable[[str], dict[date, float]]

_PLAN_WORDS = {"direct", "regular", "growth", "plan", "option", "idcw", "dividend",
               "reinvestment", "payout", "fund", "-"}

#: NAVs in the export are rounded to 2 decimals.
NAV_TOLERANCE = 0.006
#: A NAV is applied on the order date or a few business days later.
NAV_WINDOW = range(-1, 6)
SAMPLE_SIZE = 6


def _queries(name: str) -> list[str]:
    words = re.sub(r"[^\w\s&]", " ", name).split()
    core = [w for w in words if w.lower() not in _PLAN_WORDS]
    queries = [" ".join(words)]
    if core and core != words:
        queries.append(" ".join(core))
    if len(core) > 3:
        queries.append(" ".join(core[:3]))
    return list(dict.fromkeys(q for q in queries if q))


def _sample(txns: list[Txn]) -> list[Txn]:
    priced = [t for t in txns if t.nav]
    if len(priced) <= SAMPLE_SIZE:
        return priced
    step = (len(priced) - 1) / (SAMPLE_SIZE - 1)
    return [priced[round(i * step)] for i in range(SAMPLE_SIZE)]


def nav_matches(history: dict[date, float], txns: Iterable[Txn]) -> bool:
    """Every sampled transaction's NAV appears in the history near its date."""
    checked = 0
    for t in txns:
        checked += 1
        if not any(
            (t.date + timedelta(days=d)) in history
            and abs(history[t.date + timedelta(days=d)] - t.nav) <= NAV_TOLERANCE
            for d in NAV_WINDOW
        ):
            return False
    return checked > 0


def resolve_amfi_codes(
    portfolio: Portfolio,
    search: SearchFn,
    history: HistoryFn,
    known: dict[str, dict] | None = None,
    max_candidates: int = 25,
) -> dict[str, dict]:
    """Attach AMFI codes to Groww holdings, verified against NAV history.

    Returns the mapping (Groww name -> code, official name), including entries
    from `known` that are still in use. Holdings that cannot be matched to
    exactly one scheme are left without a code and named in a warning.
    """
    known = dict(known or {})
    mapping: dict[str, dict] = {}
    unresolved: list[str] = []
    unchecked: list[str] = []

    for h in portfolio.holdings:
        if h.name in known and known[h.name].get("amfi_code"):
            h.amfi_code = str(known[h.name]["amfi_code"])
            mapping[h.name] = known[h.name]
            continue

        sample = _sample(h.transactions)
        candidates: dict[str, str] = {}
        lookup_failed = False
        for query in _queries(h.name):
            try:
                rows = search(query)
            except Exception:  # noqa: BLE001 - recorded, decided below
                lookup_failed = True
                continue
            for r in rows:
                code = str(r.get("schemeCode") or "")
                if code:
                    candidates.setdefault(code, str(r.get("schemeName") or ""))
            if len(candidates) >= max_candidates:
                break

        matches = []
        for code, official in list(candidates.items())[:max_candidates]:
            try:
                series = history(code)
            except Exception:  # noqa: BLE001 - recorded, decided below
                lookup_failed = True
                continue
            if nav_matches(series, sample):
                matches.append((code, official))

        # A failed lookup means a candidate went unchecked, so a single match
        # cannot be called unique. Leave it for the next load rather than risk
        # attaching the wrong scheme.
        if len(matches) == 1 and not lookup_failed:
            code, official = matches[0]
            h.amfi_code = code
            mapping[h.name] = {"amfi_code": code, "scheme_name": official,
                               "verified_transactions": len(sample)}
        elif lookup_failed:
            unchecked.append(h.name)
        else:
            unresolved.append(h.name)

    if unchecked:
        portfolio.warnings.append(
            f"mfapi.in did not respond while checking {len(unchecked)} fund(s), so their "
            "prices are not refreshed yet; they will be checked again next time: "
            + "; ".join(unchecked)
        )
    if unresolved:
        portfolio.warnings.append(
            f"Could not identify {len(unresolved)} fund(s) by NAV history, so their "
            "prices cannot be refreshed: " + "; ".join(unresolved)
        )
    return mapping


def load_codes(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def save_codes(path: Path, mapping: dict[str, dict]) -> None:
    path.write_text(json.dumps(mapping, indent=2, ensure_ascii=False, sort_keys=True) + "\n",
                    encoding="utf-8")


# --- Month-end positions, for the dashboard's monthly snapshots ------------------


def _month_end(year: int, month: int) -> date:
    first_next = date(year + (month == 12), month % 12 + 1, 1)
    return first_next - timedelta(days=1)


def _months(start: date, end: date) -> list[tuple[str, date]]:
    """(YYYY-MM, valuation date) from start's month to end's month.

    The valuation date is the month's last day, or `end` itself for the month
    containing it, so the current month is valued today rather than in future.
    """
    out = []
    y, m = start.year, start.month
    while (y, m) <= (end.year, end.month):
        when = min(_month_end(y, m), end)
        out.append((f"{y:04d}-{m:02d}", when))
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def monthly_positions(portfolio: Portfolio, history: HistoryFn, today: date) -> list[dict]:
    """Each fund's units, amount invested, NAV and value at every month end.

    Built from the transactions, so it is exact for every month the statement
    covers. A fund appears in every month it is held. The month it is fully
    redeemed is included with zero value so the exit is booked as money out;
    months after that are omitted until it is bought again. `invested` follows the engine's cost basis rule: purchases minus
    redemption proceeds, never below zero.
    """
    from .market import nav_on

    out = []
    for h in portfolio.holdings:
        if not h.amfi_code or not h.transactions:
            continue
        series = history(h.amfi_code)
        txns = sorted(h.transactions, key=lambda t: t.date)
        months = []
        held_before = False
        for month, when in _months(txns[0].date, today):
            done = [t for t in txns if t.date <= when]
            units = sum(t.units or 0 for t in done if t.kind == TxnKind.BUY) \
                - sum(t.units or 0 for t in done if t.kind == TxnKind.SELL)
            if abs(units) < UNIT_TOLERANCE:
                units = 0.0
            invested = max(sum(t.amount for t in done if t.kind == TxnKind.BUY)
                           - sum(t.amount for t in done if t.kind == TxnKind.SELL), 0.0)
            priced = nav_on(series, when)
            if priced is None:
                raise ValueError(f"No NAV within 10 days of {when} for AMFI code {h.amfi_code}")
            _, nav = priced
            units = round(max(units, 0.0), 4)
            if units == 0 and not held_before:
                continue         # not held this month
            months.append({
                "month": month,
                "units": units,
                "invested": round(invested, 2) if units > 0 else 0.0,
                "nav": nav,
                "value": round(units * nav, 2),
            })
            # A zero month books the exit as money out; later months are skipped
            # until the fund is bought again.
            held_before = units > 0
        out.append({
            "name": h.name,
            "kind": "mf",
            "amfi_code": h.amfi_code,
            "asset_class": h.asset_class.value,
            "held": bool(months) and months[-1]["units"] > 0,
            "months": months,
        })
    return out
