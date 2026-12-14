"""peAk engine service: the analytics engine over a local HTTP API.

The dashboard calls this from its own server code. It binds to 127.0.0.1 only
and refuses any request whose Host header is not a loopback name, so a web page
in the browser cannot reach it through DNS rebinding.

It wraps the engine; it never reimplements it. Every number comes from
`newfin.analytics` and `newfin.toolkit`, exactly as the CLI produces it.
"""

from __future__ import annotations

import base64
import binascii
import json
import os
import re
import tempfile
import threading
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from newfin import __version__, analytics, config, groww, groww_stocks, lookthrough, market, sample, toolkit
from newfin.models import Portfolio

DEFAULT_PORT = 8765
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
SOURCES = ("demo", "groww")
GROWW_CODES_FILE = "scheme_codes.json"


class EngineError(Exception):
    """A problem the user can act on, reported as a 503 with a plain message."""


class UploadError(Exception):
    """An uploaded report was refused. Reported as a 422; nothing on disk changed."""


#: The three Groww reports, by the name Groww gives each download.
REPORT_KINDS = {
    groww.STATEMENT_PREFIX: "Mutual Funds order history",
    groww_stocks.ORDERS_PREFIX: "Stocks order history",
    groww_stocks.HOLDINGS_PREFIX: "Stocks holdings statement",
}
#: A browser adds " (1)" to a second download of the same file; that is still the report.
_REPORT_NAME = re.compile(r"^([A-Za-z0-9_\-]+?)(?: ?\(\d+\))?\.xlsx$")
MAX_REPORT_BYTES = 5_000_000
#: Where replaced reports are kept, so an upload never destroys the only copy.
PREVIOUS_DIR = "previous"


def _check_report(path: Path, prefix: str) -> None:
    """Parse one report the way the loader will, so a wrong file is named before anything moves."""
    if prefix == groww.STATEMENT_PREFIX:
        groww.parse_order_history(path)
    elif prefix == groww_stocks.ORDERS_PREFIX:
        groww_stocks.parse_orders(path)
    else:
        groww_stocks.parse_holdings(path)


def install_reports(groww_dir: Path, files: list[tuple[str, bytes]], try_load: Any) -> Any:
    """Replace Groww reports with uploaded ones, all or nothing.

    Each file is checked on its own first. The new files then take the place of
    the old ones and `try_load` reads the whole set: stock orders must still
    reconcile with the holdings statement. If that fails, the new files are
    removed and the old ones put back exactly as they were. On success the
    replaced files move to `previous/`. Returns whatever `try_load` returns.
    """
    if not files:
        raise UploadError("No files were uploaded.")
    staged: list[tuple[str, str, bytes]] = []  # (prefix, file name, content)
    for raw_name, data in files:
        match = _REPORT_NAME.match(Path(raw_name).name)
        prefix = next((p for p in REPORT_KINDS if match and match.group(1).startswith(p)), None)
        if prefix is None:
            raise UploadError(
                f"{Path(raw_name).name!r} is not a Groww report this app reads. Upload the files as Groww "
                "names them: " + ", ".join(f"{p}_….xlsx" for p in REPORT_KINDS) + "."
            )
        label = REPORT_KINDS[prefix]
        if any(p == prefix for p, _, _ in staged):
            raise UploadError(f"Two files were uploaded for the {label}. Upload one of each.")
        if len(data) > MAX_REPORT_BYTES:
            raise UploadError(f"The {label} file is larger than {MAX_REPORT_BYTES // 1_000_000} MB.")
        staged.append((prefix, f"{match.group(1)}.xlsx", data))

    with tempfile.TemporaryDirectory() as tmp:
        for prefix, name, data in staged:
            path = Path(tmp) / name
            path.write_bytes(data)
            try:
                _check_report(path, prefix)
            except groww.GrowwFormatError as exc:
                raise UploadError(f"{REPORT_KINDS[prefix]}: {exc}") from exc
            except Exception as exc:  # noqa: BLE001 - not a spreadsheet at all
                raise UploadError(
                    f"{REPORT_KINDS[prefix]}: this is not an Excel file from Groww's Reports page."
                ) from exc

    groww_dir.mkdir(parents=True, exist_ok=True)
    parked: list[tuple[Path, Path]] = []  # (where it was, where it waits)
    written: list[Path] = []
    try:
        for prefix, name, data in staged:
            for old in groww_dir.glob(f"{prefix}*.xlsx"):
                waiting = groww_dir / f".{old.name}.replaced"
                old.rename(waiting)
                parked.append((old, waiting))
            dest = groww_dir / name
            dest.write_bytes(data)
            written.append(dest)
        loaded = try_load()
    except Exception:
        for path in written:
            path.unlink(missing_ok=True)
        for old, waiting in parked:
            waiting.rename(old)
        raise
    if parked:
        previous = groww_dir / PREVIOUS_DIR
        previous.mkdir(exist_ok=True)
        for old, waiting in parked:
            waiting.replace(previous / old.name)
    return loaded


class JSON(JSONResponse):
    """JSON that keeps the rupee sign and tolerates dates in tool results."""

    def render(self, content: Any) -> bytes:
        return json.dumps(content, ensure_ascii=False, default=str).encode("utf-8")


@dataclass
class Loaded:
    source: str
    portfolio: Portfolio
    fund_holdings: list = field(default_factory=list)
    holdings_errors: list[str] = field(default_factory=list)
    loaded_at: str = ""
    loaded_on: date = field(default_factory=date.today)
    #: The stock import (tickers, demerger carve-outs), when Groww stock reports were read.
    stocks: groww_stocks.StockImport | None = None

    @property
    def context(self) -> toolkit.Context:
        return toolkit.Context(portfolio=self.portfolio,
                               fund_holdings=self.fund_holdings)


@dataclass
class Sources:
    """Where each data source lives, and the network calls it may make."""
    holdings_dir: Path
    groww_dir: Path
    search: groww.SearchFn = market.mfapi_search
    history: groww.HistoryFn = market.nav_history
    refresh: Any = market.refresh
    splits: groww_stocks.SplitsFn = market.split_events
    ticker_for_isin: groww_stocks.TickerFn = market.ticker_for_isin
    equity_history: groww_stocks.HistoryFn = market.equity_history


def resolve_source(requested: str | None, sources: Sources) -> str:
    """An explicit source, or auto: Groww reports when present, else the demo."""
    if requested:
        if requested not in SOURCES:
            raise EngineError(f"Unknown source {requested!r}; use one of: {', '.join(SOURCES)}")
        return requested
    if groww.latest_statement(sources.groww_dir) or groww.latest_statement(sources.groww_dir, groww_stocks.ORDERS_PREFIX):
        return "groww"
    return "demo"


def _load_groww(sources: Sources) -> tuple[Portfolio, groww_stocks.StockImport | None]:
    """Mutual funds and stocks from Groww's exports, as one portfolio."""
    path = groww.latest_statement(sources.groww_dir)
    try:
        stocks = groww_stocks.load(sources.groww_dir, sources.splits, sources.ticker_for_isin,
                                   sources.equity_history)
    except groww.GrowwFormatError as exc:
        raise EngineError(f"Could not read the Groww stock reports: {exc}") from exc
    if path is None and stocks is None:
        raise EngineError(f"No Groww reports (.xlsx) found in {sources.groww_dir}.")

    if path is not None:
        try:
            portfolio = groww.parse_order_history(path)
        except groww.GrowwFormatError as exc:
            raise EngineError(f"Could not read the Groww statement: {exc}") from exc
        codes_file = sources.groww_dir / GROWW_CODES_FILE
        known = groww.load_codes(codes_file)
        mapping = groww.resolve_amfi_codes(portfolio, sources.search, sources.history, known=known)
        if mapping != known:
            groww.save_codes(codes_file, mapping)
    else:
        portfolio = Portfolio(as_of=stocks.portfolio.as_of)

    if stocks is not None:
        portfolio.holdings += stocks.portfolio.holdings
        portfolio.sources += stocks.portfolio.sources
        portfolio.warnings += stocks.portfolio.warnings
        portfolio.as_of = max(portfolio.as_of, stocks.portfolio.as_of)

    try:
        stats = sources.refresh(portfolio)
    except Exception as exc:  # noqa: BLE001 - stale prices are reported, not fatal
        portfolio.warnings.append(f"Prices could not be refreshed ({type(exc).__name__}).")
    else:
        if stats.get("updated") or stats.get("cached"):
            portfolio.warnings = [w for w in portfolio.warnings
                                  if not w.startswith("Values use the NAV of each fund's last")]
    return portfolio, stocks


def load(source: str, sources: Sources) -> Loaded:
    holdings_dir = sources.holdings_dir
    stocks = None
    if source == "demo":
        portfolio = sample.build()
    else:
        portfolio, stocks = _load_groww(sources)

    holdings, errors = lookthrough.load_holdings_dir(holdings_dir)
    return Loaded(
        source=source,
        portfolio=portfolio,
        fund_holdings=holdings or [],
        holdings_errors=list(errors),
        loaded_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        loaded_on=date.today(),
        stocks=stocks,
    )


class ToolCall(BaseModel):
    arguments: dict[str, Any] = Field(default_factory=dict)


class Reload(BaseModel):
    source: str | None = None


class ReportFile(BaseModel):
    name: str
    content_b64: str


class Upload(BaseModel):
    files: list[ReportFile]


def create_app(
    source: str | None = None,
    holdings_dir: Path | None = None,
    groww_dir: Path | None = None,
    **network: Any,
) -> FastAPI:
    """Build the service. Arguments override config, which keeps tests hermetic.

    `network` may replace `search`, `history` and `refresh`, so tests never call
    mfapi.in.
    """
    sources = Sources(
        holdings_dir=holdings_dir or config.HOLDINGS_DIR,
        groww_dir=groww_dir or (config.DATA_DIR / "groww"),
        **network,
    )
    requested = source or os.environ.get("PEAK_ENGINE_SOURCE") or None

    app = FastAPI(title="peAk engine", version=__version__,
                  docs_url=None, redoc_url=None, openapi_url=None)
    # Held for the whole of a load, so concurrent requests wait for one load
    # instead of starting their own.
    lock = threading.Lock()
    state: dict[str, Loaded] = {}

    def needs_load() -> bool:
        # Re-read and re-price once a day, so NAVs never lag the dashboard's
        # own daily price refresh by more than a day.
        loaded = state.get("loaded")
        return loaded is None or loaded.loaded_on != date.today()

    def current() -> Loaded:
        with lock:
            if needs_load():
                state["loaded"] = load(resolve_source(requested, sources), sources)
            return state["loaded"]

    def preload() -> threading.Thread:
        """Load in the background, so /health answers while a slow load runs.

        Reading Groww reports and pricing every holding takes tens of seconds;
        a health check that waited for it would time out and the dashboard
        would think the engine was down.
        """
        def run() -> None:
            try:
                current()
            except Exception:  # noqa: BLE001 - the next request retries and reports it
                pass

        thread = threading.Thread(target=run, name="peak-engine-load", daemon=True)
        thread.start()
        return thread

    app.state.preload = preload

    @app.middleware("http")
    async def loopback_only(request: Request, call_next):
        host = (request.headers.get("host") or "").rsplit(":", 1)[0].lower()
        if request.headers.get("host", "").startswith("[::1]"):
            host = "[::1]"
        if host not in LOOPBACK_HOSTS:
            return JSON({"error": "The engine only answers requests addressed to localhost."},
                        status_code=403)
        # The dashboard calls from its own server, which sends no Origin. A request
        # that carries one comes from a web page in a browser, and no page may
        # change what the engine holds.
        if request.method != "GET" and request.headers.get("origin"):
            return JSON({"error": "The engine does not accept requests from web pages."},
                        status_code=403)
        return await call_next(request)

    @app.exception_handler(EngineError)
    async def engine_error(_request: Request, exc: EngineError) -> Response:
        return JSON({"error": str(exc)}, status_code=503)

    @app.exception_handler(UploadError)
    async def upload_error(_request: Request, exc: UploadError) -> Response:
        return JSON({"error": str(exc)}, status_code=422)

    @app.get("/health")
    def health() -> JSON:
        loading = not lock.acquire(blocking=False)
        if not loading:
            lock.release()
        loaded = state.get("loaded")
        if loaded is None and not loading:
            loaded = current()  # nothing loaded or loading: load now, and report any error
        elif loaded is not None and not loading and needs_load():
            preload()  # answer from yesterday's data and refresh behind it
        if loaded is None:
            return JSON({"status": "loading",
                         "error": "The engine is still reading your reports and prices. "
                                  "This takes about a minute after it starts; try again shortly."},
                        status_code=503)
        return JSON({
            "status": "ok",
            "version": __version__,
            "source": loaded.source,
            "holdings": len(loaded.portfolio.holdings),
            "fund_disclosures": len(loaded.fund_holdings),
            "loaded_at": loaded.loaded_at,
        })

    @app.get("/report")
    def report() -> JSON:
        loaded = current()
        body = analytics.build_report(loaded.portfolio,
                                      fund_holdings=loaded.fund_holdings or None)
        if loaded.holdings_errors:
            body["warnings"] = list(body.get("warnings", [])) + [
                f"holdings file: {m}" for m in loaded.holdings_errors
            ]
        return JSON({"source": loaded.source, "report": body})

    @app.get("/tools")
    def tools() -> JSON:
        return JSON({"tools": [
            {"name": t.name, "description": t.description, "parameters": t.parameters}
            for t in toolkit.TOOLS
        ]})

    @app.post("/tools/{name}")
    def call_tool(name: str, body: ToolCall | None = None) -> JSON:
        if name not in toolkit.BY_NAME:
            return JSON({"error": f"Unknown tool {name!r}",
                         "available_tools": sorted(toolkit.BY_NAME)}, status_code=404)
        loaded = current()
        result = toolkit.call(loaded.context, name, (body or ToolCall()).arguments)
        return JSON({"tool": name, "source": loaded.source, "result": result})

    @app.get("/groww/monthly")
    def groww_monthly() -> JSON:
        """Month-end units, invested, NAV and value per Groww fund, for the dashboard sync."""
        loaded = current()
        if loaded.source != "groww":
            return JSON({"error": "The engine is not reading a Groww order history, so "
                                  "there is nothing to sync."}, status_code=409)
        try:
            funds = groww.monthly_positions(loaded.portfolio, sources.history, date.today())
            if loaded.stocks is not None:
                funds += groww_stocks.monthly_positions(loaded.stocks, sources.equity_history, date.today())
        except Exception as exc:  # noqa: BLE001 - network or missing NAV
            raise EngineError(
                f"Could not build monthly figures ({type(exc).__name__}: {exc}). Try again."
            ) from exc
        unmatched = [h.name for h in loaded.portfolio.holdings if h.kind.value == "mutual_fund" and not h.amfi_code]
        return JSON({
            "source": loaded.source,
            "as_of": date.today().isoformat(),
            "statement": loaded.portfolio.sources,
            "funds": funds,
            "unmatched": unmatched,
        })

    @app.get("/returns")
    def returns() -> JSON:
        """XIRR for every holding and for the whole portfolio, from every transaction date.

        Funds carry `amfi_code`; stocks carry `ticker` and every symbol they are known
        by, so the dashboard can join on identifiers and never on a display name.
        """
        loaded = current()
        p = loaded.portfolio
        tickers = loaded.stocks.tickers if loaded.stocks else {}
        aliases = loaded.stocks.aliases if loaded.stocks else {}

        def pct(rate: float | None) -> float | None:
            return round(rate * 100, 2) if rate is not None else None

        rows = []
        for h in p.holdings:
            flows = [t.date for t in h.transactions if t.is_cashflow]
            is_stock = h.kind.value == "stock"
            rows.append({
                "name": h.name,
                "kind": "stock" if is_stock else "mf",
                "amfi_code": h.amfi_code,
                "ticker": tickers.get(h.isin or "") if is_stock else None,
                "aliases": aliases.get(h.isin or "", [h.symbol] if h.symbol else []) if is_stock else [],
                "held": h.value > 0,
                "xirr_pct": pct(analytics.holding_xirr(h, p.as_of)),
                "first_flow": min(flows).isoformat() if flows else None,
            })
        rate, covered, excluded = analytics.portfolio_xirr(p)
        all_flows = [t.date for h in p.holdings if h.has_transaction_history
                     for t in h.transactions if t.is_cashflow]
        return JSON({
            "source": loaded.source,
            "as_of": p.as_of.isoformat(),
            "portfolio": {
                "xirr_pct": pct(rate),
                "first_flow": min(all_flows).isoformat() if all_flows else None,
                "covers_value": round(covered, 2),
                "covers_value_inr": analytics.inr(covered),
                "excludes_value": round(excluded, 2),
                "excludes_value_inr": analytics.inr(excluded),
            },
            "holdings": rows,
        })

    @app.post("/groww/reports")
    def upload_reports(body: Upload) -> JSON:
        """Take new Groww reports from the dashboard and switch to them, all or nothing."""
        try:
            files = [(f.name, base64.b64decode(f.content_b64, validate=True)) for f in body.files]
        except (binascii.Error, ValueError) as exc:
            raise UploadError("A file did not arrive intact. Try the upload again.") from exc

        def try_load() -> Loaded:
            try:
                return load("groww", sources)
            except EngineError as exc:
                # The files are the cause, so this is the uploader's to fix, not a service fault.
                raise UploadError(str(exc)) from exc

        with lock:
            fresh = install_reports(sources.groww_dir, files, try_load)
            state["loaded"] = fresh
        return JSON({
            "status": "ok",
            "source": fresh.source,
            "holdings": len(fresh.portfolio.holdings),
            "reports": fresh.portfolio.sources,
            "loaded_at": fresh.loaded_at,
        })

    @app.post("/reload")
    def reload(body: Reload | None = None) -> JSON:
        chosen = (body.source if body else None) or requested
        fresh = load(resolve_source(chosen, sources), sources)
        with lock:
            state["loaded"] = fresh
        return JSON({"status": "ok", "source": fresh.source,
                     "holdings": len(fresh.portfolio.holdings),
                     "loaded_at": fresh.loaded_at})

    return app
