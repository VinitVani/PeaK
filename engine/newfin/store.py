"""SQLite price cache: one quote per instrument per day, so repeated loads on the
same day cost no network calls. Market data only; portfolio data is never stored here."""

from __future__ import annotations

import sqlite3
from datetime import date, datetime

from .config import DB_PATH

_SCHEMA = """
CREATE TABLE IF NOT EXISTS price_cache (
    key        TEXT NOT NULL,          -- amfi code or ticker
    kind       TEXT NOT NULL,          -- 'nav' | 'equity'
    as_of      TEXT NOT NULL,          -- ISO date the quote is for
    price      REAL NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (key, kind, as_of)
);
"""


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.executescript(_SCHEMA)
    return conn


# --- price cache -------------------------------------------------------------


def cached_price(key: str, kind: str, as_of: date) -> float | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT price FROM price_cache WHERE key=? AND kind=? AND as_of=?",
            (key, kind, as_of.isoformat()),
        ).fetchone()
    return row["price"] if row else None


def cache_price(key: str, kind: str, as_of: date, price: float) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO price_cache (key, kind, as_of, price, fetched_at)"
            " VALUES (?, ?, ?, ?, ?)",
            (key, kind, as_of.isoformat(), price, datetime.now().isoformat()),
        )
