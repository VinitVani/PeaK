"""The calculation core must stay independent of the service and of any database.

DESIGN_RULES.md rule 1: the core never imports the web layer, reads the
environment outside `newfin.config`, or touches a database other than its price
cache. Prose does not stop anyone from adding the import later, and by then the
coupling is load-bearing. These tests are the enforceable form of the rule.

Why it matters: the core is plain Python over in-memory objects, which is why
the whole suite runs offline in seconds.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

CORE = Path(__file__).resolve().parent.parent / "newfin"

# The one module allowed to read the environment. Everything else receives
# configuration as arguments.
CONFIG_MODULE = "config.py"

# `store.py` is the market-data price cache. Market data is not portfolio data, so its
# SQLite use is allowed. The rule that matters is enforced below: no calculation module
# may import it.
DB_EXEMPT = {"store.py"}

# The modules that must stay pure functions over in-memory objects.
ANALYTICAL = {
    "models.py", "classify.py", "analytics.py", "whatif.py", "scenarios.py",
    "behaviour.py", "lookthrough.py", "groww.py", "groww_stocks.py",
}

FORBIDDEN_IMPORTS = {
    # The service layer, and anything that implies it.
    "peak_service", "fastapi", "starlette", "uvicorn",
    # Persistence. If a core function needs stored data, the caller passes it in.
    "sqlite3", "sqlalchemy",
}


def core_modules() -> list[Path]:
    files = sorted(CORE.rglob("*.py"))
    assert files, f"no modules found under {CORE} — has the layout changed?"
    return files


def _module_id(path: Path) -> str:
    return str(path.relative_to(CORE))


ALL_MODULES = core_modules()
MODULE_IDS = [_module_id(p) for p in ALL_MODULES]


def _imported_roots(tree: ast.AST) -> set[str]:
    """Top-level package name of every import in the module."""
    roots: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                roots.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom):
            # `from . import x` has no module; relative imports stay in-core.
            if node.level == 0 and node.module:
                roots.add(node.module.split(".")[0])
    return roots


@pytest.mark.parametrize("path", ALL_MODULES, ids=MODULE_IDS)
def test_core_does_not_import_web_or_database(path: Path) -> None:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    offenders = _imported_roots(tree) & FORBIDDEN_IMPORTS

    if path.name in DB_EXEMPT:
        # The exemption covers persistence only. A web import is never allowed.
        offenders -= {"sqlite3"}

    assert not offenders, (
        f"{_module_id(path)} imports {sorted(offenders)}.\n"
        "The analytical core must not depend on the web layer or a database "
        "(DESIGN_RULES.md rule 1). If this module needs persisted data, "
        "the web layer should pass it in as an argument."
    )


def test_analytical_modules_do_not_import_the_local_store() -> None:
    """The invariant `store.py`'s exemption depends on.

    `store.py` may use SQLite because it is a market-data cache. That stays
    harmless only while no analytical module reaches for it — the moment
    `analytics.py` imports `store`, computing a report needs a database file
    and the offline test guarantee is gone.
    """
    offenders: list[str] = []

    for path in ALL_MODULES:
        if path.name not in ANALYTICAL:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module == "store":
                offenders.append(f"{path.name}:{node.lineno}")
            elif isinstance(node, ast.ImportFrom) and node.level and any(
                a.name == "store" for a in node.names
            ):
                offenders.append(f"{path.name}:{node.lineno}")
            elif isinstance(node, ast.Import) and any(
                a.name.split(".")[-1] == "store" for a in node.names
            ):
                offenders.append(f"{path.name}:{node.lineno}")

    assert not offenders, (
        f"Analytical modules import the local store: {offenders}.\n"
        "Computing a report must never require a database file. Pass the data "
        "in, or move the caching into the market-data layer."
    )


def test_analytical_modules_stay_pure() -> None:
    """Belt and braces: the named analytical modules exist and are clean."""
    present = {p.name for p in ALL_MODULES}
    missing = ANALYTICAL - present
    assert not missing, (
        f"ANALYTICAL names modules that no longer exist: {sorted(missing)}. "
        "Update the set, or the purity checks silently cover nothing."
    )


@pytest.mark.parametrize("path", ALL_MODULES, ids=MODULE_IDS)
def test_only_config_reads_the_environment(path: Path) -> None:
    if path.name == CONFIG_MODULE:
        pytest.skip("newfin/config.py is the designated configuration boundary")

    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    hits: list[str] = []

    for node in ast.walk(tree):
        if not isinstance(node, ast.Attribute):
            continue
        # Matches os.environ, os.getenv, and os.environ.get(...)
        value = node.value
        if isinstance(value, ast.Name) and value.id == "os":
            if node.attr in {"environ", "getenv"}:
                hits.append(f"os.{node.attr} at line {node.lineno}")

    assert not hits, (
        f"{_module_id(path)} reads the environment directly: {hits}.\n"
        "Only newfin/config.py may do so "
        "Read the value there and pass it in, so the core stays configurable "
        "from tests without mutating process state."
    )


def test_core_is_importable_without_optional_dependencies() -> None:
    """The core must import with no network and no service installed."""
    import importlib

    for name in ("analytics", "models", "classify", "groww", "groww_stocks", "whatif", "scenarios", "behaviour"):
        importlib.import_module(f"newfin.{name}")


def test_the_guard_itself_catches_a_violation(tmp_path: Path) -> None:
    """A test that never fails proves nothing. This asserts the check works."""
    offending = tmp_path / "bad_module.py"
    offending.write_text("from fastapi import FastAPI\n", encoding="utf-8")

    tree = ast.parse(offending.read_text(encoding="utf-8"))
    assert _imported_roots(tree) & FORBIDDEN_IMPORTS == {"fastapi"}
