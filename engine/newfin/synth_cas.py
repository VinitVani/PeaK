"""Generate a synthetic CAMS DETAILED CAS PDF from a Portfolio.

Why this exists: `ingest.py` is the module most likely to break — it depends
on the physical layout of a third-party PDF. Real statements can't be committed
as fixtures (they're personal financial data), so we synthesise one that
exercises the same code path.

This writes a PDF that `casparser` genuinely parses. The layout is
coordinate-sensitive because the CAMS parser detects table columns from
x-positions rather than from any markup:

  * numeric columns are right-aligned; the parser only looks within
    NUMERIC_ZONE_WIDTH (55pt) to the left of each column's right edge
  * the "Unit" / "Balance" header words must have x-centres within 30pt of
    each other to be merged into one "Unit Balance" column
  * a table header needs >= 4 recognised labels inside a 15pt y-window

Not a byte-level replica of a real CAS — it is a fixture that satisfies the
same parser contract.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.pdfencrypt import StandardEncryption
from reportlab.pdfgen import canvas

from .models import Portfolio, TxnKind

# --- layout ------------------------------------------------------------------

PAGE_W, PAGE_H = A4
MARGIN_TOP = PAGE_H - 50
MARGIN_BOTTOM = 60
LINE = 12.0

FONT = "Helvetica"
FONT_BOLD = "Helvetica-Bold"
SIZE = 7.5

# Column anchors. Left-aligned columns use x as the start; right-aligned use
# it as the right edge. Spacing keeps each 55pt numeric zone clear of its
# neighbour so values can't be attributed to the wrong column.
X_DATE = 40.0
X_TXN = 95.0
X_AMOUNT = 330.0      # right edge
X_UNITS = 395.0       # right edge
X_PRICE = 455.0       # right edge
X_BALANCE = 545.0     # right edge

_TXN_LABEL = {
    TxnKind.BUY: "Purchase",
    TxnKind.SELL: "Redemption",
    TxnKind.SWITCH_IN: "Switch In",
    TxnKind.SWITCH_OUT: "Switch Out",
    TxnKind.DIVIDEND: "Dividend Payout",
    TxnKind.TAX: "STT Paid",
    TxnKind.OTHER: "Misc",
}


def _fmt(value: float, places: int = 2) -> str:
    """Indian-grouped number, as CAS statements print them."""
    neg = value < 0
    whole, frac = f"{abs(value):.{places}f}".split(".")
    if len(whole) > 3:
        head, tail = whole[:-3], whole[-3:]
        parts = []
        while len(head) > 2:
            parts.insert(0, head[-2:])
            head = head[:-2]
        if head:
            parts.insert(0, head)
        whole = ",".join(parts) + "," + tail
    out = f"{whole}.{frac}"
    return f"({out})" if neg else out


def _cas_date(d: date) -> str:
    return d.strftime("%d-%b-%Y")


class _Writer:
    """Thin wrapper that tracks the cursor and paginates."""

    def __init__(self, c: canvas.Canvas):
        self.c = c
        self.y = MARGIN_TOP
        self.page = 1
        # True while emitting transaction rows. A real CAS repeats the table
        # header on every page; without that, the parser stops recognising
        # rows after a page break and silently drops the rest of the table.
        self._in_table = False

    def _ensure(self, needed: float = LINE) -> None:
        if self.y - needed < MARGIN_BOTTOM:
            self.new_page()
            if self._in_table:
                self._draw_txn_header()

    def new_page(self) -> None:
        self.c.showPage()
        self.page += 1
        self.y = MARGIN_TOP
        # The issuer marker must appear within the first two pages for
        # detection, but repeating it per page mirrors the real statement.
        self.c.setFont(FONT, 6)
        self.c.drawString(40, PAGE_H - 25, "CAMSCASWS")
        self.c.drawRightString(PAGE_W - 40, PAGE_H - 25, f"Page {self.page}")
        self.c.setFont(FONT, SIZE)

    def text(self, s: str, x: float = 40.0, bold: bool = False,
             size: float = SIZE) -> None:
        self._ensure()
        self.c.setFont(FONT_BOLD if bold else FONT, size)
        self.c.drawString(x, self.y, s)
        self.c.setFont(FONT, SIZE)
        self.y -= LINE

    def blank(self, n: int = 1) -> None:
        self.y -= LINE * n

    def row(self, cells: list[tuple[str, float, str]]) -> None:
        """One table row. Each cell is (text, x, 'left'|'right')."""
        self._ensure()
        self.c.setFont(FONT, SIZE)
        for value, x, align in cells:
            if align == "right":
                self.c.drawRightString(x, self.y, value)
            else:
                self.c.drawString(x, self.y, value)
        self.y -= LINE

    def txn_header(self) -> None:
        """Open a transaction table, emitting its header."""
        if self.y - LINE * 3 < MARGIN_BOTTOM:
            self.new_page()
        self._in_table = True
        self._draw_txn_header()

    def end_table(self) -> None:
        self._in_table = False

    def _draw_txn_header(self) -> None:
        """Two-baseline transaction table header.

        The parser requires >=4 recognised labels within a 15pt window, and
        merges "Unit"+"Balance" only when their x-centres are within 30pt —
        so both are right-aligned to the same anchor.
        """
        self.c.setFont(FONT_BOLD, SIZE)
        self.c.drawString(X_DATE, self.y, "Date")
        self.c.drawString(X_TXN, self.y, "Transaction")
        self.c.drawRightString(X_AMOUNT, self.y, "Amount")
        self.c.drawRightString(X_UNITS, self.y, "Units")
        self.c.drawRightString(X_PRICE, self.y, "Price")
        self.c.drawRightString(X_BALANCE, self.y, "Unit")
        self.y -= LINE * 0.8
        self.c.drawRightString(X_AMOUNT, self.y, "(INR)")
        self.c.drawRightString(X_PRICE, self.y, "(INR)")
        self.c.drawRightString(X_BALANCE, self.y, "Balance")
        self.y -= LINE
        self.c.setFont(FONT, SIZE)


def _amc_of(scheme_name: str) -> str:
    """Derive a plausible AMC header from the scheme name."""
    house = scheme_name.split(" - ")[0]
    words = house.split()
    known = {
        "Parag": "PPFAS Mutual Fund",
        "Nippon": "Nippon India Mutual Fund",
        "UTI": "UTI Mutual Fund",
        "ICICI": "ICICI Prudential Mutual Fund",
        "Motilal": "Motilal Oswal Mutual Fund",
        "HDFC": "HDFC Mutual Fund",
        "Axis": "Axis Mutual Fund",
        "SBI": "SBI Mutual Fund",
    }
    return known.get(words[0], f"{words[0]} Mutual Fund")


def _scheme_code(name: str) -> str:
    """Fabricate a CAMS-style scheme code: uppercase alphanumerics + dash."""
    initials = "".join(w[0] for w in name.split() if w[:1].isalpha())[:6]
    return initials.upper() or "SCHEME"


def write_cas(portfolio: Portfolio, out_path: str | Path, pan: str,
              period_from: date | None = None) -> Path:
    """Render `portfolio`'s mutual fund holdings as a CAMS DETAILED CAS PDF.

    Only mutual funds are written — a CAMS statement covers MF folios, not
    demat equity. Encrypted with `pan` as the user password, matching how
    real statements arrive.
    """
    out_path = Path(out_path)
    mf = [h for h in portfolio.holdings if h.transactions]
    if not mf:
        raise ValueError("Portfolio has no holdings with transaction history")

    earliest = min(t.date for h in mf for t in h.transactions)
    period_from = period_from or earliest

    c = canvas.Canvas(
        str(out_path),
        pagesize=A4,
        encrypt=StandardEncryption(userPassword=pan, canPrint=1),
    )
    c.setTitle("Consolidated Account Statement")
    w = _Writer(c)

    # --- page 1 header: issuer marker + statement type + investor ---
    c.setFont(FONT, 6)
    c.drawString(40, PAGE_H - 25, "CAMSCASWS")
    c.drawRightString(PAGE_W - 40, PAGE_H - 25, "Page 1")
    c.setFont(FONT, SIZE)

    w.text("Consolidated Account Statement", bold=True, size=11)
    w.blank()
    w.text(f"{_cas_date(period_from)} To {_cas_date(portfolio.as_of)}", bold=True)
    w.blank()
    # The investor block has a fixed order the parser anchors on:
    #   Email Id: -> name -> address lines -> Mobile: (which terminates it).
    # It must sit in the top-left column (x < 200pt).
    w.text("Email Id: investor@example.com")
    w.text(portfolio.investor_name.upper() or "INVESTOR NAME", bold=True)
    w.text("FLAT 4B, SUNRISE APARTMENTS")
    w.text("KORAMANGALA 5TH BLOCK")
    w.text("BENGALURU 560095")
    w.text("Mobile: +919876543210")
    w.blank()
    w.text(
        "This synthetic statement was generated for software testing. "
        "It is not a real CAS and contains no real holdings.",
        size=6,
    )
    w.blank()

    # --- one block per AMC, then per folio, then per scheme ---
    by_amc: dict[str, list] = {}
    for h in mf:
        by_amc.setdefault(_amc_of(h.name), []).append(h)

    for amc, holdings in by_amc.items():
        w.blank()
        w.text(amc, bold=True, size=8.5)
        w.blank(0.5)

        for h in holdings:
            folio = h.folio or "00000000 / 00"
            w.text(f"Folio No : {folio}    PAN : {pan}    KYC : OK    PAN : OK")

            # Scheme header. Needs a scheme-code prefix ending in a dash,
            # then the name, then the ISIN / Advisor / Registrar markers.
            code = _scheme_code(h.name)
            isin = h.isin or "INF000000000"
            w.text(
                f"{code}-{h.name} - ISIN: {isin} "
                f"(Advisor: ARN-11111) Registrar : CAMS"
            )
            w.text("Nominee 1: NOT REGISTERED")
            w.blank(0.4)

            w.text("Opening Unit Balance : 0.000")
            w.txn_header()

            balance = 0.0
            for t in sorted(h.transactions, key=lambda x: x.date):
                units = t.units or 0.0
                if t.kind == TxnKind.BUY or t.kind == TxnKind.SWITCH_IN:
                    balance += units
                elif t.kind in (TxnKind.SELL, TxnKind.SWITCH_OUT):
                    balance -= units
                w.row([
                    (_cas_date(t.date), X_DATE, "left"),
                    (_TXN_LABEL.get(t.kind, "Misc"), X_TXN, "left"),
                    (_fmt(t.amount), X_AMOUNT, "right"),
                    (_fmt(units, 3), X_UNITS, "right"),
                    (_fmt(t.nav or 0.0, 4), X_PRICE, "right"),
                    (_fmt(balance, 3), X_BALANCE, "right"),
                ])

            w.end_table()
            w.blank(0.4)
            w.text(f"Closing Unit Balance : {_fmt(h.units, 3)}")
            nav_date = _cas_date(portfolio.as_of)
            w.text(f"NAV on {nav_date} : INR {_fmt(h.nav or 0.0, 4)}")
            basis = h.cost_basis
            if basis is not None:
                w.text(f"Total Cost Value : {_fmt(basis)}")
            w.text(f"Valuation on {nav_date} : INR {_fmt(h.value)}")
            w.blank()

    c.save()
    return out_path
