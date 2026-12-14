"""Live market data.

  Mutual fund NAVs -> MFAPI.in (free, no key, AMFI-sourced)
  Equity prices    -> yfinance, NSE via `.NS` with a `.BO` fallback

CAS statements are month-end snapshots, so their valuations go stale fast.
`refresh` re-prices everything to the latest close. Results are cached in
SQLite per (instrument, date) so repeated runs on the same day cost nothing.
"""

from __future__ import annotations

import time
import warnings
from datetime import date, datetime, timedelta

import requests

from . import store
from .models import AssetClass, Holding, HoldingKind, Portfolio

MFAPI_BASE = "https://api.mfapi.in/mf"
TIMEOUT = 20

#: Full NAV series are large (10k+ points), so they are held in memory rather than
#: round-tripped through SQLite per lookup. Each is kept for the day it was fetched:
#: the service runs for weeks, and a series that never refreshed would leave the
#: current month without a price.
_NAV_SERIES_CACHE: dict[str, tuple[date, dict[date, float]]] = {}


def _fresh(cache: dict[str, tuple[date, dict[date, float]]], key: str) -> dict[date, float] | None:
    hit = cache.get(key)
    return hit[1] if hit is not None and hit[0] == date.today() else None

# MFAPI's scheme_category is authoritative — prefer it over name keywords.
_CATEGORY_MAP = [
    ("gold", AssetClass.GOLD),
    ("silver", AssetClass.GOLD),
    ("fof overseas", AssetClass.INTERNATIONAL),
    ("equity scheme", AssetClass.EQUITY),
    ("debt scheme", AssetClass.DEBT),
    ("hybrid scheme", AssetClass.HYBRID),
    ("solution oriented", AssetClass.HYBRID),
    ("money market", AssetClass.DEBT),
    ("liquid", AssetClass.DEBT),
]


class MarketDataError(RuntimeError):
    pass


def _parse_mfapi_date(text: str) -> date:
    return datetime.strptime(text, "%d-%m-%Y").date()


def latest_nav(amfi_code: str) -> tuple[date, float, str | None]:
    """Latest NAV for an AMFI scheme code.

    Returns (nav_date, nav, scheme_category).
    """
    resp = requests.get(f"{MFAPI_BASE}/{amfi_code}/latest", timeout=TIMEOUT)
    resp.raise_for_status()
    payload = resp.json()

    if payload.get("status") != "SUCCESS" or not payload.get("data"):
        raise MarketDataError(f"No NAV returned for AMFI code {amfi_code}")

    entry = payload["data"][0]
    category = (payload.get("meta") or {}).get("scheme_category")
    return _parse_mfapi_date(entry["date"]), float(entry["nav"]), category


def _get(url: str, *, params: dict | None = None, timeout: float = TIMEOUT,
         attempts: int = 3, backoff: float = 2.0) -> requests.Response:
    """GET with retries on timeouts and dropped connections.

    mfapi.in is a free service that is intermittently slow; a single timeout
    should not make a fund look unknown.
    """
    for attempt in range(1, attempts + 1):
        try:
            resp = requests.get(url, params=params, timeout=timeout)
            resp.raise_for_status()
            return resp
        except (requests.Timeout, requests.ConnectionError):
            if attempt == attempts:
                raise
            time.sleep(backoff * attempt)
    raise AssertionError("unreachable")


def mfapi_search(query: str) -> list[dict]:
    """Scheme search on mfapi.in: rows of {schemeCode, schemeName}."""
    return _get(f"{MFAPI_BASE}/search", params={"q": query}).json() or []


def nav_history(amfi_code: str) -> dict[date, float]:
    """Full daily NAV series for a scheme, oldest to newest.

    MFAPI serves the complete AMFI history — typically 10+ years — which is
    what makes benchmarking, stress testing and counterfactuals possible.
    Cached in memory per process; the series only grows by one point a day so
    re-fetching within a run is waste.
    """
    cached = _fresh(_NAV_SERIES_CACHE, amfi_code)
    if cached is not None:
        return cached

    try:
        payload = _get(f"{MFAPI_BASE}/{amfi_code}", timeout=60).json()
    except requests.RequestException:
        stale = _NAV_SERIES_CACHE.get(amfi_code)
        if stale is None:
            raise
        return stale[1]  # mfapi.in is down: yesterday's series beats none
    if payload.get("status") != "SUCCESS" or not payload.get("data"):
        raise MarketDataError(f"No NAV history for AMFI code {amfi_code}")

    series: dict[date, float] = {}
    for row in payload["data"]:
        try:
            series[_parse_mfapi_date(row["date"])] = float(row["nav"])
        except (ValueError, KeyError, TypeError):
            continue  # AMFI occasionally emits blank or malformed rows

    if not series:
        raise MarketDataError(f"NAV history for {amfi_code} contained no usable rows")

    _NAV_SERIES_CACHE[amfi_code] = (date.today(), series)
    return series


def nav_on(series: dict[date, float], when: date) -> tuple[date, float] | None:
    """NAV on `when`, or the most recent prior trading day.

    Markets close on weekends and holidays, and a SIP debited on a Sunday is
    priced on the next available NAV. Walking backwards up to 10 days covers
    long holiday clusters without silently matching a stale price.
    """
    for offset in range(11):
        probe = when - timedelta(days=offset)
        if probe in series:
            return probe, series[probe]
    return None


def scheme_meta(amfi_code: str) -> dict:
    """Fund house, category and scheme type for a scheme code."""
    resp = requests.get(f"{MFAPI_BASE}/{amfi_code}/latest", timeout=TIMEOUT)
    resp.raise_for_status()
    return (resp.json() or {}).get("meta") or {}


def latest_equity_price(symbol: str) -> tuple[date, float]:
    """Latest close for an NSE/BSE ticker. Tries NSE, falls back to BSE."""
    import logging

    import yfinance as yf

    # yfinance logs 404s to stderr for every miss. We already surface failures
    # as warnings on the report, so silence the duplicate noise.
    logging.getLogger("yfinance").setLevel(logging.CRITICAL)

    for suffix in (".NS", ".BO"):
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")
                hist = yf.Ticker(f"{symbol}{suffix}").history(period="5d")
            if hist is not None and len(hist) > 0:
                last = hist.iloc[-1]
                when = hist.index[-1].date()
                return when, float(last["Close"])
        except Exception:
            continue
    raise MarketDataError(f"No price found for {symbol} on NSE or BSE")


_EQUITY_SERIES_CACHE: dict[str, tuple[date, dict[date, float]]] = {}


def _quiet_yfinance():
    import logging

    logging.getLogger("yfinance").setLevel(logging.CRITICAL)


def equity_history(ticker: str) -> dict[date, float]:
    """Daily closes for a Yahoo ticker (e.g. RELIANCE.NS), adjusted for splits and
    bonus issues but not for dividends. Cached per process."""
    cached = _fresh(_EQUITY_SERIES_CACHE, ticker)
    if cached is not None:
        return cached
    import yfinance as yf

    _quiet_yfinance()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        hist = yf.Ticker(ticker).history(period="max", auto_adjust=False)
    if hist is None or len(hist) == 0:
        stale = _EQUITY_SERIES_CACHE.get(ticker)
        if stale is not None:
            return stale[1]  # Yahoo returned nothing this time: keep the last series
        raise MarketDataError(f"No price history for {ticker}")
    series = {idx.date(): float(close) for idx, close in hist["Close"].items() if close == close}
    _EQUITY_SERIES_CACHE[ticker] = (date.today(), series)
    return series


def split_events(ticker: str) -> list[tuple[date, float]]:
    """Splits and bonus issues as (ex-date, ratio): 2.0 means each share became two."""
    import yfinance as yf

    _quiet_yfinance()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        splits = yf.Ticker(ticker).splits
    if splits is None:
        return []
    return [(idx.date(), float(ratio)) for idx, ratio in splits.items() if float(ratio) > 0]


def ticker_for_isin(isin: str) -> str | None:
    """The NSE (else BSE) Yahoo ticker for an ISIN, or None."""
    import yfinance as yf

    _quiet_yfinance()
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        quotes = yf.Search(isin, max_results=5).quotes
    symbols = [q.get("symbol", "") for q in quotes]
    for suffix in (".NS", ".BO"):
        for sym in symbols:
            if sym.endswith(suffix):
                return sym
    return None


def _reclassify(h: Holding, category: str | None) -> None:
    if not category:
        return
    lowered = category.lower()
    # "Index Funds" and "ETFs" are wrappers, not asset classes: an SDL index fund is
    # debt and a gold ETF is gold. The name already answered that, so only fill a gap.
    if ("index" in lowered or "etf" in lowered) and "gold" not in lowered and "silver" not in lowered:
        if h.asset_class == AssetClass.OTHER:
            h.asset_class = AssetClass.EQUITY
        return
    for needle, asset_class in _CATEGORY_MAP:
        if needle in lowered:
            h.asset_class = asset_class
            return


def refresh(p: Portfolio, use_cache: bool = True) -> dict[str, int]:
    """Re-price every holding to the latest available close, in place.

    Units are treated as ground truth from the CAS; only price and value are
    updated. Failures are collected rather than raised — one delisted ticker
    should not block the whole report.
    """
    stats = {"updated": 0, "cached": 0, "failed": 0, "skipped": 0}
    today = date.today()

    for h in p.holdings:
        if h.units <= 0:
            stats["skipped"] += 1
            continue

        try:
            if h.kind == HoldingKind.MUTUAL_FUND and h.amfi_code:
                key, kind = h.amfi_code, "nav"
                hit = store.cached_price(key, kind, today) if use_cache else None
                if hit is not None:
                    price = hit
                    stats["cached"] += 1
                else:
                    _, price, category = latest_nav(h.amfi_code)
                    _reclassify(h, category)
                    store.cache_price(key, kind, today, price)
                    stats["updated"] += 1

            elif h.kind == HoldingKind.STOCK and h.symbol:
                key, kind = h.symbol, "equity"
                hit = store.cached_price(key, kind, today) if use_cache else None
                if hit is not None:
                    price = hit
                    stats["cached"] += 1
                else:
                    _, price = latest_equity_price(h.symbol)
                    store.cache_price(key, kind, today, price)
                    stats["updated"] += 1
            else:
                # Bonds and NPS have no free live feed; keep the CAS valuation.
                stats["skipped"] += 1
                continue

            h.nav = price
            h.value = h.units * price

        except Exception as exc:
            stats["failed"] += 1
            p.warnings.append(
                f"Could not re-price {h.name}: {type(exc).__name__}: {exc}"
            )

    if stats["updated"] or stats["cached"]:
        p.as_of = today
    return stats
