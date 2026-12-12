"""SQLite persistence: a price cache and a history of portfolio snapshots.

Snapshots let you answer "how did allocation drift over the last six months"
later on, without needing to re-fetch anything.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import date, datetime
from typing import Any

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

CREATE TABLE IF NOT EXISTS snapshots (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    taken_at  TEXT NOT NULL,
    as_of     TEXT NOT NULL,
    total     REAL NOT NULL,
    report    TEXT NOT NULL           -- full analytics report as JSON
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


# --- snapshots ---------------------------------------------------------------


def save_snapshot(report: dict[str, Any]) -> int:
    with connect() as conn:
        cur = conn.execute(
            "INSERT INTO snapshots (taken_at, as_of, total, report) VALUES (?, ?, ?, ?)",
            (
                datetime.now().isoformat(),
                report["as_of"],
                report["totals"]["value"],
                json.dumps(report),
            ),
        )
        return int(cur.lastrowid)


def recent_snapshots(limit: int = 10) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, taken_at, as_of, total FROM snapshots"
            " ORDER BY id DESC LIMIT ?",
            (limit,),
        ).fetchall()
    return [dict(r) for r in rows]
