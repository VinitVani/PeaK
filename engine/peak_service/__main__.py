"""Run the engine service: `python -m peak_service` (127.0.0.1 only)."""

from __future__ import annotations

import os

import uvicorn

from .app import DEFAULT_PORT, create_app


def main() -> None:
    port = int(os.environ.get("PEAK_ENGINE_PORT", DEFAULT_PORT))
    # Loopback only, deliberately not configurable: portfolio data must not be
    # reachable from another machine.
    uvicorn.run(create_app(), host="127.0.0.1", port=port, log_level="info")


if __name__ == "__main__":
    main()
