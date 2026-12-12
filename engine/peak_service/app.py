"""peAk engine service: the analytics engine over a local HTTP API.

The dashboard calls this from its own server code. It binds to 127.0.0.1 only
and refuses any request whose Host header is not a loopback name, so a web page
in the browser cannot reach it through DNS rebinding.

It wraps the engine; it never reimplements it. Every number comes from
`newfin.analytics` and `newfin.toolkit`, exactly as the CLI produces it.
"""

from __future__ import annotations

import json
import os
import threading
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from newfin import __version__, analytics, config, lookthrough, sample, toolkit
from newfin.models import Portfolio

DEFAULT_PORT = 8765
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
SOURCES = ("demo", "cas")


class EngineError(Exception):
    """A problem the user can act on, reported as a 503 with a plain message."""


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

    @property
    def context(self) -> toolkit.Context:
        return toolkit.Context(portfolio=self.portfolio,
                               fund_holdings=self.fund_holdings)


def _has_cas_files(cas_dir: Path) -> bool:
    return cas_dir.is_dir() and any(cas_dir.glob("*.pdf"))


def resolve_source(requested: str | None, cas_dir: Path) -> str:
    """`demo`, `cas`, or auto: real statements when they and a password exist."""
    if requested:
        if requested not in SOURCES:
            raise EngineError(f"Unknown source {requested!r}; use one of: {', '.join(SOURCES)}")
        return requested
    if _has_cas_files(cas_dir) and config.cas_password():
        return "cas"
    return "demo"


def load(source: str, cas_dir: Path, holdings_dir: Path) -> Loaded:
    if source == "demo":
        portfolio = sample.build()
    else:
        password = config.cas_password()
        if not password:
            raise EngineError(
                "CAS_PASSWORD is not set. Add it to engine/.env to read your statements."
            )
        if not _has_cas_files(cas_dir):
            raise EngineError(f"No CAS statements found in {cas_dir}.")
        from newfin import ingest

        try:
            portfolio = ingest.load_all(cas_dir, password)
        except FileNotFoundError as exc:
            raise EngineError(str(exc)) from exc
        except Exception as exc:  # noqa: BLE001 - parser errors become a plain message
            # The type name only: parser messages can echo document contents.
            raise EngineError(
                f"Could not read the CAS statements ({type(exc).__name__}). "
                "Check the password and that the files are CAS PDFs."
            ) from exc

    holdings, errors = lookthrough.load_holdings_dir(holdings_dir)
    return Loaded(
        source=source,
        portfolio=portfolio,
        fund_holdings=holdings or [],
        holdings_errors=list(errors),
        loaded_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
    )


class ToolCall(BaseModel):
    arguments: dict[str, Any] = Field(default_factory=dict)


class Reload(BaseModel):
    source: str | None = None


def create_app(
    source: str | None = None,
    cas_dir: Path | None = None,
    holdings_dir: Path | None = None,
) -> FastAPI:
    """Build the service. Arguments override config, which keeps tests hermetic."""
    cas_dir = cas_dir or config.CAS_DIR
    holdings_dir = holdings_dir or config.HOLDINGS_DIR
    requested = source or os.environ.get("PEAK_ENGINE_SOURCE") or None

    app = FastAPI(title="peAk engine", version=__version__,
                  docs_url=None, redoc_url=None, openapi_url=None)
    lock = threading.Lock()
    state: dict[str, Loaded] = {}

    def current() -> Loaded:
        with lock:
            if "loaded" not in state:
                state["loaded"] = load(resolve_source(requested, cas_dir),
                                       cas_dir, holdings_dir)
            return state["loaded"]

    @app.middleware("http")
    async def loopback_only(request: Request, call_next):
        host = (request.headers.get("host") or "").rsplit(":", 1)[0].lower()
        if request.headers.get("host", "").startswith("[::1]"):
            host = "[::1]"
        if host not in LOOPBACK_HOSTS:
            return JSON({"error": "The engine only answers requests addressed to localhost."},
                        status_code=403)
        return await call_next(request)

    @app.exception_handler(EngineError)
    async def engine_error(_request: Request, exc: EngineError) -> Response:
        return JSON({"error": str(exc)}, status_code=503)

    @app.get("/health")
    def health() -> JSON:
        loaded = current()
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

    @app.post("/reload")
    def reload(body: Reload | None = None) -> JSON:
        chosen = (body.source if body else None) or requested
        fresh = load(resolve_source(chosen, cas_dir), cas_dir, holdings_dir)
        with lock:
            state["loaded"] = fresh
        return JSON({"status": "ok", "source": fresh.source,
                     "holdings": len(fresh.portfolio.holdings),
                     "loaded_at": fresh.loaded_at})

    return app
