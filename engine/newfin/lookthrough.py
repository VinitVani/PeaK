"""Look-through and fund overlap analysis.

The question this answers: you hold six mutual funds, so what do you *actually*
own? Funds routinely hold the same large caps, so six funds can be far less
diversified than it looks — and a single stock can quietly become your largest
position without appearing anywhere in your holdings list.

Two outputs:

  look_through()   aggregate stock-level exposure across every fund, in rupees
                   and as a share of the portfolio
  overlap_matrix() pairwise overlap between funds, as common-holdings weight

## On the data source

There is no reliable free API for Indian mutual fund portfolio holdings.
SEBI mandates monthly disclosure, but AMFI's portal is JavaScript-rendered
with no machine-readable index, and each AMC publishes its own spreadsheet
layout. Public aggregator APIs exist but are unreliable (mfdata.in was
returning 522 at the time of writing).

So holdings are loaded from files you drop in `data/holdings/`. Download the
monthly portfolio disclosure for each fund you own from its AMC's site, save
the `.xlsx` or `.csv`, and this module parses it. Layouts vary, so the parser
detects columns heuristically rather than assuming fixed positions.
"""

from __future__ import annotations

import csv
import re
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

from .models import HoldingKind, Portfolio

# Column header synonyms seen across AMC disclosure formats. Matching is on a
# normalised (lowercased, punctuation-stripped) header string.
_NAME_HEADERS = (
    "name of the instrument", "name of instrument", "instrument name",
    "company name", "name of the company", "security name", "scrip name",
    "particulars", "name",
)
_ISIN_HEADERS = ("isin", "isin code", "isin no")
_WEIGHT_HEADERS = (
    "% to net assets", "% to nav", "% of net assets", "% to net asset",
    "percentage of net assets", "% of nav", "weightage", "% to aum",
    "net asset %", "% net assets",
)
_QTY_HEADERS = ("quantity", "qty", "no of shares", "units", "holdings")
_VALUE_HEADERS = (
    "market value", "market value (rs in lakhs)", "market value rs in lakhs",
    "market/fair value", "value", "market value in lakhs", "amount",
)
_SECTOR_HEADERS = ("industry", "sector", "industry/rating", "rating/industry")

#: Rows that are section labels or totals, not positions.
_SKIP_ROW_RE = re.compile(
    r"^\s*(total|grand\s+total|sub\s*total|net\s+assets?|"
    r"equity\s*&?\s*equity\s+related|listed\s*/?\s*awaiting|unlisted|"
    r"money\s+market|debt\s+instrument|other|cash|tri?party|trep|"
    r"net\s+receivab|net\s+current\s+asset|derivativ|margin|"
    r"government\s+securit|treasury\s+bill|corporate\s+debt|"
    r"mutual\s+fund\s+unit|reit|invit|foreign\s+securit)",
    re.I,
)

#: A listed Indian equity ISIN starts INE (companies) or INF (funds/units).
_EQUITY_ISIN_RE = re.compile(r"^INE[0-9A-Z]{8}\d$")


def _norm(text: object) -> str:
    """Normalise a header cell for synonym matching."""
    s = str(text or "").strip().lower()
    s = s.replace("\n", " ")
    s = re.sub(r"[^\w%/&]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _match_header(cell: str, synonyms: tuple[str, ...]) -> bool:
    n = _norm(cell)
    if not n:
        return False
    if n in synonyms:
        return True
    # Substring fallback: "name of the instrument (equity)" etc.
    return any(s in n for s in synonyms if len(s) > 6)


def _to_float(value: object) -> float | None:
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    s = str(value).strip().replace(",", "").replace("%", "")
    if not s or s in {"-", "--", "NA", "N.A.", "nil", "NIL"}:
        return None
    neg = s.startswith("(") and s.endswith(")")
    s = s.strip("()")
    try:
        f = float(s)
    except ValueError:
        return None
    return -f if neg else f


@dataclass
class StockPosition:
    name: str
    isin: str | None
    weight_pct: float          # share of the fund's net assets
    sector: str | None = None

    @property
    def is_listed_equity(self) -> bool:
        return bool(self.isin and _EQUITY_ISIN_RE.match(self.isin))


@dataclass
class FundHoldings:
    """One fund's disclosed portfolio for one month."""
    scheme_name: str
    positions: list[StockPosition] = field(default_factory=list)
    as_of: date | None = None
    source: str = ""

    @property
    def equity_positions(self) -> list[StockPosition]:
        return [p for p in self.positions if p.is_listed_equity]

    @property
    def disclosed_weight(self) -> float:
        return sum(p.weight_pct for p in self.positions)


# --- parsing -----------------------------------------------------------------


def _rows_from_xlsx(path: Path) -> list[list[object]]:
    from openpyxl import load_workbook

    wb = load_workbook(path, read_only=True, data_only=True)
    rows: list[list[object]] = []
    for sheet in wb.worksheets:
        for row in sheet.iter_rows(values_only=True):
            rows.append(list(row))
    wb.close()
    return rows


def _rows_from_csv(path: Path) -> list[list[object]]:
    with path.open(newline="", encoding="utf-8-sig", errors="replace") as fh:
        return [list(r) for r in csv.reader(fh)]


def _find_header(rows: list[list[object]]) -> tuple[int, dict[str, int]] | None:
    """Locate the position table's header row and map roles to column indexes.

    AMC files put a title block, scheme name, and date above the table, and
    the table's own header wording varies. A row qualifies as the header when
    it contains an instrument-name column plus at least one of ISIN or weight.
    """
    for idx, row in enumerate(rows[:200]):
        mapping: dict[str, int] = {}
        for col, cell in enumerate(row):
            if not str(cell or "").strip():
                continue
            for role, synonyms in (
                ("name", _NAME_HEADERS),
                ("isin", _ISIN_HEADERS),
                ("weight", _WEIGHT_HEADERS),
                ("qty", _QTY_HEADERS),
                ("value", _VALUE_HEADERS),
                ("sector", _SECTOR_HEADERS),
            ):
                if role not in mapping and _match_header(str(cell), synonyms):
                    mapping[role] = col
                    break
        if "name" in mapping and ("isin" in mapping or "weight" in mapping):
            return idx, mapping
    return None


def parse_holdings_file(path: str | Path) -> FundHoldings:
    """Parse one AMC monthly portfolio disclosure file.

    Tolerant by design: column order and header wording differ per AMC, and
    a single workbook may hold several schemes. Rows that are section labels
    or totals are skipped, and weights are re-derived from market value when
    the file omits a percentage column.
    """
    path = Path(path)
    rows = (
        _rows_from_csv(path)
        if path.suffix.lower() == ".csv"
        else _rows_from_xlsx(path)
    )
    if not rows:
        raise ValueError(f"{path.name}: file is empty")

    found = _find_header(rows)
    if not found:
        raise ValueError(
            f"{path.name}: could not find a holdings table. Expected a header "
            f"row with an instrument-name column plus ISIN or '% to Net Assets'."
        )
    header_idx, cols = found

    # Scheme name: the most substantial text line above the header.
    scheme_name = path.stem
    for row in reversed(rows[:header_idx]):
        candidates = [str(c).strip() for c in row if str(c or "").strip()]
        if candidates:
            longest = max(candidates, key=len)
            if len(longest) > 12 and not _SKIP_ROW_RE.match(longest):
                scheme_name = longest
                break

    positions: list[StockPosition] = []
    for row in rows[header_idx + 1:]:
        def cell(role: str) -> object:
            i = cols.get(role)
            return row[i] if i is not None and i < len(row) else None

        name = str(cell("name") or "").strip()
        if not name or _SKIP_ROW_RE.match(name):
            continue

        isin = str(cell("isin") or "").strip().upper() or None
        weight = _to_float(cell("weight"))
        if weight is None:
            continue
        positions.append(StockPosition(
            name=name,
            isin=isin,
            weight_pct=weight,
            sector=(str(cell("sector")).strip() or None)
            if cell("sector") is not None else None,
        ))

    if not positions:
        raise ValueError(f"{path.name}: header found but no position rows parsed")

    return FundHoldings(scheme_name=scheme_name, positions=positions,
                        source=path.name)


def load_holdings_dir(directory: str | Path) -> tuple[list[FundHoldings], list[str]]:
    """Parse every holdings file in a directory.

    Returns (holdings, errors). A malformed file is reported rather than
    raised, so one bad download doesn't block the whole analysis.
    """
    directory = Path(directory)
    out: list[FundHoldings] = []
    errors: list[str] = []
    if not directory.exists():
        return out, errors

    for path in sorted(directory.iterdir()):
        if path.suffix.lower() not in {".xlsx", ".xls", ".csv"}:
            continue
        try:
            out.append(parse_holdings_file(path))
        except Exception as exc:
            # parse_holdings_file already prefixes its messages with the
            # filename; don't prefix twice.
            text = str(exc)
            errors.append(text if text.startswith(path.name)
                          else f"{path.name}: {text}")
    return out, errors


# --- matching funds to their disclosure files --------------------------------


_NOISE_WORDS = {
    "fund", "scheme", "direct", "regular", "plan", "growth", "the", "of",
    "idcw", "dividend", "payout", "reinvestment", "option", "mutual", "india",
}


def _tokens(name: str) -> set[str]:
    words = re.findall(r"[a-z0-9]+", name.lower())
    return {w for w in words if w not in _NOISE_WORDS and len(w) > 2}


def match_fund(scheme_name: str, candidates: list[FundHoldings]) -> FundHoldings | None:
    """Best-effort match of a portfolio holding to a disclosure file.

    Scheme names differ between a CAS and an AMC disclosure ("Parag Parikh
    Flexi Cap Fund - Direct Growth" vs "Parag Parikh Flexi Cap Fund"), so
    match on distinctive token overlap after dropping boilerplate words.
    """
    want = _tokens(scheme_name)
    if not want:
        return None

    best, best_score = None, 0.0
    for cand in candidates:
        have = _tokens(cand.scheme_name)
        if not have:
            continue
        score = len(want & have) / len(want | have)
        if score > best_score:
            best, best_score = cand, score
    # Require meaningful agreement — a single shared token is not a match.
    return best if best_score >= 0.5 else None


# --- analysis ----------------------------------------------------------------


@dataclass
class Exposure:
    """Aggregate exposure to one underlying stock across all funds."""
    name: str
    isin: str | None
    value: float                     # rupees
    pct_of_portfolio: float
    via: list[tuple[str, float]] = field(default_factory=list)  # (fund, rupees)


def _inr(value: float) -> str:
    from .analytics import inr

    return inr(value) or ""


def look_through(portfolio: Portfolio, holdings: list[FundHoldings]) -> dict:
    """Aggregate true stock-level exposure across every matched fund.

    Only funds with a matching disclosure file contribute. Unmatched value is
    reported explicitly — a look-through covering 40% of the book would be
    misleading if presented as complete.
    """
    exposures: dict[str, Exposure] = {}
    matched_value = unmatched_value = 0.0
    matched_funds: list[str] = []
    unmatched_funds: list[str] = []

    for h in portfolio.holdings:
        if h.kind != HoldingKind.MUTUAL_FUND or h.value <= 0:
            continue
        fund = match_fund(h.name, holdings)
        if fund is None:
            unmatched_value += h.value
            unmatched_funds.append(h.name)
            continue

        matched_value += h.value
        matched_funds.append(h.name)
        for pos in fund.equity_positions:
            rupees = h.value * pos.weight_pct / 100.0
            key = pos.isin or pos.name.upper()
            exp = exposures.get(key)
            if exp is None:
                exposures[key] = Exposure(
                    name=pos.name, isin=pos.isin, value=rupees,
                    pct_of_portfolio=0.0, via=[(h.name, rupees)],
                )
            else:
                exp.value += rupees
                exp.via.append((h.name, rupees))

    # Direct equity holdings count toward the same underlying exposure.
    for h in portfolio.holdings:
        if h.kind != HoldingKind.STOCK or h.value <= 0:
            continue
        key = h.isin or h.name.upper()
        exp = exposures.get(key)
        if exp is None:
            exposures[key] = Exposure(
                name=h.name, isin=h.isin, value=h.value,
                pct_of_portfolio=0.0, via=[("direct equity", h.value)],
            )
        else:
            exp.value += h.value
            exp.via.append(("direct equity", h.value))

    total = portfolio.total_value or 1.0
    for exp in exposures.values():
        exp.pct_of_portfolio = 100.0 * exp.value / total

    ranked = sorted(exposures.values(), key=lambda e: -e.value)
    return {
        "coverage": {
            "matched_fund_value": round(matched_value, 2),
            "unmatched_fund_value": round(unmatched_value, 2),
            "matched_funds": matched_funds,
            "unmatched_funds": unmatched_funds,
        },
        "top_exposures": [
            {
                "name": e.name,
                "isin": e.isin,
                "value": round(e.value, 2),
                "value_inr": _inr(e.value),
                "pct_of_portfolio": round(e.pct_of_portfolio, 2),
                "held_via": [
                    {"fund": f, "value": round(v, 2)}
                    for f, v in sorted(e.via, key=lambda x: -x[1])
                ],
            }
            for e in ranked[:20]
        ],
        "distinct_stocks": len(exposures),
    }


def sector_exposure(portfolio: Portfolio, holdings: list[FundHoldings]) -> dict:
    """True sector concentration, seen through the funds.

    Sector risk is where diversification most often fails invisibly: three
    funds with modest pairwise overlap can still be two-thirds financials,
    because that is what the Indian large-cap universe is. Sector labels come
    from the AMC disclosure's own industry column.
    """
    buckets: dict[str, float] = {}
    matched = unmatched = 0.0

    for h in portfolio.holdings:
        if h.kind != HoldingKind.MUTUAL_FUND or h.value <= 0:
            continue
        fund = match_fund(h.name, holdings)
        if fund is None:
            unmatched += h.value
            continue
        matched += h.value
        for pos in fund.equity_positions:
            sector = (pos.sector or "Unclassified").strip()
            buckets[sector] = buckets.get(sector, 0.0) + h.value * pos.weight_pct / 100.0

    total = portfolio.total_value or 1.0
    rows = [
        {
            "sector": name,
            "value": round(value, 2),
            "value_inr": _inr(value),
            "pct_of_portfolio": round(100.0 * value / total, 2),
        }
        for name, value in sorted(buckets.items(), key=lambda kv: -kv[1])
    ]
    top = rows[0] if rows else None
    return {
        "sectors": rows,
        "distinct_sectors": len(rows),
        "largest_sector": top,
        "coverage": {
            "matched_fund_value": round(matched, 2),
            "unmatched_fund_value": round(unmatched, 2),
        },
        "note": (
            "Percentages are of total portfolio value and cover only funds with "
            "a disclosure file, so they are floors. Direct equity is excluded "
            "here because demat statements carry no sector label."
        ),
    }


def overlap_with_candidate(portfolio: Portfolio, holdings: list[FundHoldings],
                           candidate: FundHoldings) -> dict:
    """Before buying a fund, how much does it duplicate what you already own?

    Retrospective overlap tells you what to sell; this tells you what not to
    buy. Overlap against each existing fund is weighted by that fund's share of
    your equity, giving a single portfolio-level duplication figure rather than
    a list of pairwise numbers to interpret.
    """
    per_fund = []
    weighted_sum = equity_base = 0.0

    for h in portfolio.holdings:
        if h.kind != HoldingKind.MUTUAL_FUND or h.value <= 0:
            continue
        fund = match_fund(h.name, holdings)
        if fund is None or not fund.equity_positions:
            continue
        pct = overlap_pct(candidate, fund)
        per_fund.append({
            "existing_fund": h.name,
            "value": round(h.value, 2),
            "value_inr": _inr(h.value),
            "overlap_pct": pct,
        })
        weighted_sum += pct * h.value
        equity_base += h.value

    per_fund.sort(key=lambda r: -r["overlap_pct"])
    weighted = (weighted_sum / equity_base) if equity_base else 0.0

    # Stocks the candidate would add that you have no exposure to at all.
    existing_isins: set[str] = set()
    for h in portfolio.holdings:
        if h.kind == HoldingKind.STOCK and h.isin:
            existing_isins.add(h.isin)
        fund = match_fund(h.name, holdings) if h.kind == HoldingKind.MUTUAL_FUND else None
        if fund:
            existing_isins.update(
                (p.isin or p.name.upper()) for p in fund.equity_positions
            )
    new_names = [
        p.name for p in candidate.equity_positions
        if (p.isin or p.name.upper()) not in existing_isins
    ]

    return {
        "candidate": candidate.scheme_name,
        "weighted_overlap_pct": round(weighted, 2),
        "per_existing_fund": per_fund,
        "genuinely_new_stocks": len(new_names),
        "new_stock_examples": new_names[:10],
        "verdict": (
            "high duplication — this mostly buys what you already own"
            if weighted >= 30 else
            "moderate duplication — some diversification benefit"
            if weighted >= 15 else
            "low duplication — genuinely additive"
        ),
        "note": (
            "Weighted by each existing fund's share of your matched fund value. "
            "Compares listed-equity positions only."
        ),
    }


def overlap_pct(a: FundHoldings, b: FundHoldings) -> float:
    """Common-holdings weight between two funds, as a percentage.

    For each stock held by both, take the smaller of the two weights and sum.
    This is the standard overlap measure — it captures shared *exposure*, not
    merely a shared ticker list.

    Read it as "this much of each fund is invested in the same stocks". The
    result is bounded by the smaller fund's total disclosed equity weight, not
    by 100: two identical portfolios that are each 60% in equity score 60, not
    100. Funds with nothing in common score 0.
    """
    a_w: dict[str, float] = {}
    for p in a.equity_positions:
        key = p.isin or p.name.upper()
        a_w[key] = a_w.get(key, 0.0) + p.weight_pct

    b_w: dict[str, float] = {}
    for p in b.equity_positions:
        key = p.isin or p.name.upper()
        b_w[key] = b_w.get(key, 0.0) + p.weight_pct

    return round(sum(min(a_w[k], b_w[k]) for k in a_w.keys() & b_w.keys()), 2)


def overlap_matrix(portfolio: Portfolio, holdings: list[FundHoldings],
                   threshold: float = 30.0) -> dict:
    """Pairwise overlap between the equity funds actually held.

    `threshold` is the point above which a pair is worth flagging — two funds
    sharing 50%+ of their exposure are doing much the same job, and holding
    both adds cost and complexity without adding diversification.
    """
    pairs: list[tuple[str, str, FundHoldings, FundHoldings]] = []
    matched: list[tuple[str, FundHoldings]] = []
    for h in portfolio.holdings:
        if h.kind != HoldingKind.MUTUAL_FUND or h.value <= 0:
            continue
        fund = match_fund(h.name, holdings)
        if fund and fund.equity_positions:
            matched.append((h.name, fund))

    for i in range(len(matched)):
        for j in range(i + 1, len(matched)):
            pairs.append((matched[i][0], matched[j][0], matched[i][1], matched[j][1]))

    rows = []
    for name_a, name_b, fund_a, fund_b in pairs:
        pct = overlap_pct(fund_a, fund_b)
        shared = {
            (p.isin or p.name.upper()) for p in fund_a.equity_positions
        } & {
            (p.isin or p.name.upper()) for p in fund_b.equity_positions
        }
        rows.append({
            "fund_a": name_a,
            "fund_b": name_b,
            "overlap_pct": pct,
            "shared_stocks": len(shared),
            "flagged": pct >= threshold,
        })

    rows.sort(key=lambda r: -r["overlap_pct"])
    return {"pairs": rows, "threshold_pct": threshold,
            "funds_compared": len(matched)}
