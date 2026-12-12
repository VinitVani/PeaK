"""Generate synthetic AMC monthly portfolio disclosure files.

Companion to `synth_cas`. Real disclosures are public, but their layouts vary
per AMC and change over time, so committing a handful as fixtures would be
both large and unrepresentative. These generated files reproduce the *shape*
the parser has to cope with — a title block above the table, varying header
wording, section-label and total rows interleaved with positions — while
carrying holdings designed so the overlap analysis has something real to find.

Deliberate design of the fixture data:

  * the flexi-cap and the Nifty index fund share several large caps, so they
    show high overlap — the case worth flagging in a real portfolio
  * the small-cap fund shares nothing with either, showing genuine
    diversification
  * HDFC Bank is held by two funds *and* directly, so look-through surfaces a
    concentration invisible in the holdings list
  * debt, gold and international funds get no listed-equity rows
"""

from __future__ import annotations

from datetime import date
from pathlib import Path

# (name, isin, weight %, sector)
_Position = tuple[str, str, float, str]

# Large caps shared between the flexi-cap and index funds.
_HDFC = ("HDFC Bank Limited", "INE040A01034", "Banks")
_INFY = ("Infosys Limited", "INE009A01021", "IT - Software")
_TCS = ("Tata Consultancy Services Limited", "INE467B01029", "IT - Software")
_ITC = ("ITC Limited", "INE154A01025", "Diversified FMCG")
_RIL = ("Reliance Industries Limited", "INE002A01018", "Petroleum Products")
_ICICI = ("ICICI Bank Limited", "INE090A01021", "Banks")
_BHARTI = ("Bharti Airtel Limited", "INE397D01024", "Telecom - Services")
_LT = ("Larsen & Toubro Limited", "INE018A01030", "Construction")

FLEXI_CAP: list[_Position] = [
    (*_HDFC[:2], 7.80, _HDFC[2]),
    ("Bajaj Holdings & Investment Limited", "INE118A01012", 6.40, "Finance"),
    (*_ITC[:2], 5.10, _ITC[2]),
    ("Power Grid Corporation of India Limited", "INE752E01010", 4.60, "Power"),
    (*_INFY[:2], 4.20, _INFY[2]),
    ("Coal India Limited", "INE522F01014", 3.90, "Consumable Fuels"),
    ("Maruti Suzuki India Limited", "INE585B01010", 3.50, "Automobiles"),
    (*_TCS[:2], 2.80, _TCS[2]),
    ("Cipla Limited", "INE059A01026", 2.30, "Pharmaceuticals"),
    ("Kotak Mahindra Bank Limited", "INE237A01028", 2.10, "Banks"),
]

NIFTY_INDEX: list[_Position] = [
    (*_HDFC[:2], 11.20, _HDFC[2]),
    (*_RIL[:2], 9.40, _RIL[2]),
    (*_ICICI[:2], 7.90, _ICICI[2]),
    (*_INFY[:2], 5.60, _INFY[2]),
    (*_TCS[:2], 4.10, _TCS[2]),
    (*_BHARTI[:2], 3.80, _BHARTI[2]),
    (*_ITC[:2], 3.60, _ITC[2]),
    (*_LT[:2], 3.40, _LT[2]),
    ("Axis Bank Limited", "INE238A01034", 3.10, "Banks"),
    ("State Bank of India", "INE062A01020", 2.90, "Banks"),
]

SMALL_CAP: list[_Position] = [
    ("Multi Commodity Exchange of India Limited", "INE745G01035", 3.20, "Capital Markets"),
    ("Tube Investments of India Limited", "INE974X01010", 2.80, "Auto Components"),
    ("Kalyan Jewellers India Limited", "INE303R01014", 2.60, "Consumer Durables"),
    ("Apar Industries Limited", "INE372A01015", 2.40, "Electrical Equipment"),
    ("Cyient Limited", "INE136B01020", 2.20, "IT - Services"),
    ("Fine Organic Industries Limited", "INE686Y01026", 2.00, "Chemicals"),
    ("KEI Industries Limited", "INE878B01027", 1.90, "Industrial Products"),
    ("Blue Star Limited", "INE472A01039", 1.80, "Consumer Durables"),
]

#: scheme-name substring -> position list. Funds absent here get no equities.
PORTFOLIOS: dict[str, list[_Position]] = {
    "Parag Parikh Flexi Cap": FLEXI_CAP,
    "UTI Nifty 50 Index": NIFTY_INDEX,
    "Nippon India Small Cap": SMALL_CAP,
}


def _write_xlsx(path: Path, scheme_name: str, positions: list[_Position],
                as_of: date, header_variant: int = 0) -> None:
    """Write one disclosure workbook.

    `header_variant` cycles the header wording so the parser is exercised
    against more than one AMC's phrasing.
    """
    from openpyxl import Workbook

    variants = [
        ["Name of the Instrument", "ISIN", "Industry", "Quantity",
         "Market value\n(Rs. in Lakhs)", "% to Net Assets"],
        ["Name of Instrument", "ISIN Code", "Sector", "Qty",
         "Market Value", "% to NAV"],
        ["Company Name", "ISIN", "Industry/Rating", "Quantity",
         "Market/Fair Value", "% of Net Assets"],
    ]
    header = variants[header_variant % len(variants)]

    wb = Workbook()
    ws = wb.active
    ws.title = "Portfolio"

    # Title block above the table — the parser must skip past this.
    ws.append(["Monthly Portfolio Statement"])
    ws.append([f"As on {as_of.strftime('%B %d, %Y')}"])
    ws.append([scheme_name])
    ws.append([])
    ws.append(header)

    # Section label, then positions, then a total — all shapes the parser
    # has to tolerate.
    ws.append(["Equity & Equity Related"])
    ws.append(["Listed / Awaiting listing on Stock Exchanges"])

    total_weight = 0.0
    for name, isin, weight, sector in positions:
        qty = round(weight * 12_500)
        value = round(weight * 31.4, 2)
        ws.append([name, isin, sector, qty, value, weight])
        total_weight += weight

    ws.append(["Total", None, None, None, None, round(total_weight, 2)])
    ws.append([])
    ws.append(["Cash & Cash Equivalents"])
    ws.append(["TREPS / Reverse Repo", None, None, None, None,
               round(100 - total_weight, 2)])
    ws.append(["Net Receivables / (Payables)", None, None, None, None, 0.0])
    ws.append(["Grand Total", None, None, None, None, 100.0])

    wb.save(path)


def write_all(directory: str | Path, as_of: date | None = None) -> list[Path]:
    """Generate a disclosure file for every fund in PORTFOLIOS."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    as_of = as_of or date(2026, 6, 30)

    written = []
    for i, (key, positions) in enumerate(PORTFOLIOS.items()):
        slug = key.lower().replace(" ", "_")
        path = directory / f"{slug}_portfolio_{as_of:%Y_%m}.xlsx"
        _write_xlsx(path, f"{key} Fund", positions, as_of, header_variant=i)
        written.append(path)
    return written
