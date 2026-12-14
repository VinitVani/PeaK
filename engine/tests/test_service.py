"""The local engine service must return exactly what the engine computes.

The service is a thin wrapper, so the risk is not arithmetic but drift: a
report that differs from the CLI's, a tool result reshaped on the way out, or a
service reachable from somewhere it should not be.
"""

from __future__ import annotations

import json
import re

import pytest
from fastapi.testclient import TestClient

from newfin import analytics, lookthrough, sample, synth_holdings, toolkit
from peak_service.app import create_app

# PAN format: five letters, four digits, one letter.
PAN = re.compile(r"\b[A-Z]{5}[0-9]{4}[A-Z]\b")


@pytest.fixture
def dirs(tmp_path):
    holdings = tmp_path / "holdings"
    groww_dir = tmp_path / "groww"          # empty: never the real data/groww
    groww_dir.mkdir()
    synth_holdings.write_all(holdings)
    return holdings, groww_dir


@pytest.fixture
def client(dirs):
    holdings, groww_dir = dirs
    app = create_app(source="demo", holdings_dir=holdings, groww_dir=groww_dir)
    return TestClient(app, base_url="http://127.0.0.1:8765")


def _expected_report(holdings_dir):
    fund_holdings, _ = lookthrough.load_holdings_dir(holdings_dir)
    report = analytics.build_report(sample.build(), fund_holdings=fund_holdings)
    # Round-trip through JSON so types compare the way the service sends them.
    return json.loads(json.dumps(report, ensure_ascii=False, default=str))


def test_health_reports_source_and_counts(client):
    r = client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok"
    assert body["source"] == "demo"
    assert body["holdings"] == len(sample.build().holdings)
    assert body["fund_disclosures"] > 0


def test_report_is_identical_to_the_engine(client, dirs):
    r = client.get("/report")
    assert r.status_code == 200
    body = r.json()
    assert body["source"] == "demo"
    assert body["report"] == _expected_report(dirs[0])
    assert "look_through" in body["report"]


def test_report_keeps_the_rupee_sign(client):
    raw = client.get("/report").content.decode("utf-8")
    assert "₹" in raw
    assert "\\u20b9" not in raw


def test_tools_lists_every_engine_tool(client):
    r = client.get("/tools")
    assert r.status_code == 200
    names = [t["name"] for t in r.json()["tools"]]
    assert names == [t.name for t in toolkit.TOOLS]
    assert all(t["parameters"]["type"] == "object" for t in r.json()["tools"])


@pytest.mark.parametrize("name,arguments", [
    ("harvest_plan", {}),
    ("list_stress_windows", {}),
    ("missed_sip_audit", {}),
])
def test_tool_result_is_identical_to_a_direct_call(client, dirs, name, arguments):
    fund_holdings, _ = lookthrough.load_holdings_dir(dirs[0])
    ctx = toolkit.Context(portfolio=sample.build(), fund_holdings=fund_holdings)
    expected = json.loads(json.dumps(toolkit.call(ctx, name, arguments),
                                     ensure_ascii=False, default=str))

    r = client.post(f"/tools/{name}", json={"arguments": arguments})
    assert r.status_code == 200
    assert r.json() == {"tool": name, "source": "demo", "result": expected}


def test_tool_call_without_a_body_uses_no_arguments(client):
    r = client.post("/tools/list_stress_windows")
    assert r.status_code == 200
    assert "windows" in r.json()["result"]


def test_unknown_tool_is_a_404_listing_the_real_ones(client):
    r = client.post("/tools/not_a_tool", json={"arguments": {}})
    assert r.status_code == 404
    assert "harvest_plan" in r.json()["available_tools"]


def test_bad_arguments_come_back_as_an_error_result_not_a_crash(client):
    r = client.post("/tools/harvest_plan", json={"arguments": {"nonsense": 1}})
    assert r.status_code == 200
    assert "error" in r.json()["result"]


def test_arguments_must_be_an_object(client):
    r = client.post("/tools/harvest_plan", json={"arguments": [1, 2]})
    assert r.status_code == 422


@pytest.mark.parametrize("host", ["evil.example", "192.168.1.5:8765", "peak.local"])
def test_requests_not_addressed_to_localhost_are_refused(dirs, host):
    """Blocks DNS rebinding: a web page cannot reach the engine by renaming it."""
    holdings, groww_dir = dirs
    app = create_app(source="demo", holdings_dir=holdings, groww_dir=groww_dir)
    client = TestClient(app, base_url=f"http://{host}")
    r = client.get("/report")
    assert r.status_code == 403


@pytest.mark.parametrize("host", ["localhost:8765", "127.0.0.1", "[::1]:8765"])
def test_loopback_names_are_accepted(dirs, host):
    holdings, groww_dir = dirs
    app = create_app(source="demo", holdings_dir=holdings, groww_dir=groww_dir)
    r = TestClient(app, base_url=f"http://{host}").get("/health")
    assert r.status_code == 200


def test_no_pan_in_any_response(client):
    bodies = [client.get("/health").text, client.get("/report").text,
              client.get("/tools").text]
    bodies += [client.post(f"/tools/{t}", json={"arguments": {}}).text
               for t in ("harvest_plan", "missed_sip_audit", "plan_type_audit")]
    for body in bodies:
        assert not PAN.search(body)


def test_auto_source_falls_back_to_demo_without_statements(dirs, monkeypatch):
    monkeypatch.delenv("PEAK_ENGINE_SOURCE", raising=False)
    holdings, groww_dir = dirs
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir)
    r = TestClient(app, base_url="http://127.0.0.1").get("/health")
    assert r.json()["source"] == "demo"


def test_reload_rejects_an_unknown_source(client):
    r = client.post("/reload", json={"source": "somewhere"})
    assert r.status_code == 503
    assert "Unknown source" in r.json()["error"]


def test_reload_rebuilds_the_portfolio(client):
    before = client.get("/health").json()["loaded_at"]
    r = client.post("/reload", json={"source": "demo"})
    assert r.status_code == 200
    assert r.json()["source"] == "demo"
    assert client.get("/health").json()["loaded_at"] >= before


# --- Groww source --------------------------------------------------------------

from datetime import date, timedelta  # noqa: E402

from test_groww import FILENAME, write_groww_xlsx  # noqa: E402

FAKE_HISTORIES = {
    "101": {date(2024, 4, 5): 100.0, date(2024, 5, 6): 110.0, date(2024, 6, 5): 120.0},
    "201": {date(2024, 4, 10): 2500.0, date(2024, 10, 10): 2600.0},
    "301": {date(2024, 7, 15): 20.0},
}
FAKE_SEARCH = {
    "Alpha": [{"schemeCode": 101, "schemeName": "Alpha Flexi Cap Fund - Direct Plan - Growth"}],
    "Beta": [{"schemeCode": 201, "schemeName": "Beta Liquid Fund - Direct Plan - Growth"}],
    "Gamma": [{"schemeCode": 301, "schemeName": "Gamma Gold ETF FoF - Direct Plan - Growth"}],
}


def fake_network(calls):
    def search(query):
        calls.append(("search", query))
        return next((rows for key, rows in FAKE_SEARCH.items() if key in query), [])

    def history(code):
        calls.append(("history", code))
        # Transaction-date NAVs (for matching) plus a daily series (for month ends).
        series = {date(2024, 1, 1) + timedelta(days=i): 999.0 for i in range(365 * 4)}
        series.update(FAKE_HISTORIES[code])
        return series

    def refresh(portfolio):
        calls.append(("refresh", None))
        for h in portfolio.holdings:
            if h.amfi_code and h.units > 0:
                h.nav = 150.0
                h.value = round(h.units * 150.0, 2)
        return {"updated": 2, "cached": 0, "failed": 0, "skipped": 1}

    return {"search": search, "history": history, "refresh": refresh}


@pytest.fixture
def groww_app(dirs):
    holdings, groww_dir = dirs
    write_groww_xlsx(groww_dir / FILENAME)
    calls = []
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir,
                     **fake_network(calls))
    return TestClient(app, base_url="http://127.0.0.1"), groww_dir, calls


def test_a_groww_statement_is_picked_up_automatically(groww_app):
    client, _, _ = groww_app
    body = client.get("/health").json()
    assert body["source"] == "groww"
    assert body["holdings"] == 3


def test_groww_report_uses_refreshed_prices_and_matched_codes(groww_app):
    client, _, _ = groww_app
    report = client.get("/report").json()["report"]
    alpha = next(h for h in report["holdings"] if h["name"].startswith("Alpha"))
    assert alpha["value"] == pytest.approx(round(27.42 * 150.0, 2))
    assert not any(w.startswith("Values use the NAV") for w in report["warnings"])
    assert any("covers orders from 01 Apr 2024" in w for w in report["warnings"])


def test_matched_codes_are_cached_and_reused(groww_app, dirs):
    client, groww_dir, calls = groww_app
    client.get("/health")
    cached = json.loads((groww_dir / "scheme_codes.json").read_text(encoding="utf-8"))
    assert cached["Alpha Flexi Cap Fund Direct Growth"]["amfi_code"] == "101"

    calls.clear()
    client.post("/reload", json={})
    assert not [c for c in calls if c[0] in ("search", "history")]


def test_a_broken_groww_file_is_a_clear_503(dirs):
    holdings, groww_dir = dirs
    write_groww_xlsx(groww_dir / FILENAME, header=("A", "B", "C", "D", "E", "F"))
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir,
                     **fake_network([]))
    r = TestClient(app, base_url="http://127.0.0.1").get("/health")
    assert r.status_code == 503
    assert "Groww statement" in r.json()["error"]


def test_failed_price_refresh_keeps_last_transaction_values(dirs):
    holdings, groww_dir = dirs
    write_groww_xlsx(groww_dir / FILENAME)
    network = fake_network([])

    def offline(_portfolio):
        raise ConnectionError("no network")

    network["refresh"] = offline
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir, **network)
    report = TestClient(app, base_url="http://127.0.0.1").get("/report").json()["report"]
    assert any("could not be refreshed" in w for w in report["warnings"])
    assert any(w.startswith("Values use the NAV") for w in report["warnings"])


def test_monthly_figures_for_the_groww_sync(groww_app):
    client, _, _ = groww_app
    r = client.get("/groww/monthly")
    assert r.status_code == 200
    body = r.json()
    assert body["source"] == "groww"
    names = {f["name"].split()[0]: f for f in body["funds"]}
    assert set(names) == {"Alpha", "Beta", "Gamma"}
    assert names["Beta"]["held"] is False
    assert names["Alpha"]["months"][0]["month"] == "2024-04"
    assert body["unmatched"] == []


def test_monthly_figures_need_a_groww_source(client):
    r = client.get("/groww/monthly")
    assert r.status_code == 409


def test_report_rows_carry_the_scheme_code(groww_app):
    client, _, _ = groww_app
    rows = client.get("/report").json()["report"]["holdings"]
    assert {r["amfi_code"] for r in rows} == {"101", "201", "301"}


def test_the_portfolio_is_reloaded_on_a_new_day(groww_app, monkeypatch):
    client, _, calls = groww_app
    client.get("/health")
    refreshes = sum(1 for c in calls if c[0] == "refresh")

    import peak_service.app as service

    class Tomorrow(service.date):
        @classmethod
        def today(cls):
            return service.date(2099, 1, 1)

    monkeypatch.setattr(service, "date", Tomorrow)
    # /health answers from yesterday's data at once and refreshes behind it ...
    assert client.get("/health").status_code == 200
    # ... and any request that needs today's figures waits for that refresh.
    client.get("/report")
    assert sum(1 for c in calls if c[0] == "refresh") == refreshes + 1


def _slow_load(monkeypatch):
    """Make the service's loader block until released, like reading real Groww reports."""
    import threading

    import peak_service.app as service

    started, release = threading.Event(), threading.Event()
    real = service.load

    def slow(*args, **kwargs):
        started.set()
        release.wait(5)
        return real(*args, **kwargs)

    monkeypatch.setattr(service, "load", slow)
    return started, release


def test_health_answers_while_the_first_load_runs(dirs, monkeypatch):
    started, release = _slow_load(monkeypatch)
    holdings, groww_dir = dirs
    app = create_app(source="demo", holdings_dir=holdings, groww_dir=groww_dir)
    client = TestClient(app, base_url="http://127.0.0.1")

    thread = app.state.preload()
    assert started.wait(5)
    r = client.get("/health")
    assert r.status_code == 503
    assert r.json()["status"] == "loading"
    assert "still reading" in r.json()["error"]

    release.set()
    thread.join(5)
    assert client.get("/health").json()["source"] == "demo"


def test_health_answers_from_yesterday_while_refreshing(groww_app, monkeypatch):
    client, _, _ = groww_app
    before = client.get("/health").json()["loaded_at"]

    import peak_service.app as service

    class Tomorrow(service.date):
        @classmethod
        def today(cls):
            return service.date(2099, 1, 1)

    started, release = _slow_load(monkeypatch)
    monkeypatch.setattr(service, "date", Tomorrow)
    try:
        r = client.get("/health")  # starts the refresh
        assert r.status_code == 200 and r.json()["loaded_at"] == before
        assert started.wait(5)
        r = client.get("/health")  # still refreshing: yesterday's data, not an error
        assert r.status_code == 200 and r.json()["loaded_at"] == before
    finally:
        release.set()
    client.get("/report")  # waits for the refresh to finish


# --- Groww stocks ---------------------------------------------------------------

import test_groww_stocks as gs  # noqa: E402


def test_groww_stocks_join_the_mutual_funds(dirs):
    holdings, groww_dir = dirs
    write_groww_xlsx(groww_dir / FILENAME)
    gs.write_orders(groww_dir / gs.ORDERS_FILE)
    gs.write_holdings(groww_dir / gs.HOLDINGS_FILE)
    network = fake_network([])
    network.update(splits=gs.fake_splits, ticker_for_isin=gs.fake_ticker, equity_history=gs.fake_history)
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir, **network)
    client = TestClient(app, base_url="http://127.0.0.1")

    health = client.get("/health").json()
    assert health["source"] == "groww"
    assert health["holdings"] == 3 + 5          # 3 funds, 5 stocks (one received via demerger)

    funds = client.get("/groww/monthly").json()["funds"]
    kinds = {f["kind"] for f in funds}
    assert kinds == {"mf", "stock"}
    bonus = next(f for f in funds if f["name"].startswith("BONUSCO"))
    assert bonus["ticker"] == "BONUS.NS" and bonus["held"] is True


def test_stock_reports_alone_are_a_groww_source(dirs):
    holdings, groww_dir = dirs
    gs.write_orders(groww_dir / gs.ORDERS_FILE)
    gs.write_holdings(groww_dir / gs.HOLDINGS_FILE)
    network = fake_network([])
    network.update(splits=gs.fake_splits, ticker_for_isin=gs.fake_ticker, equity_history=gs.fake_history)
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir, **network)
    body = TestClient(app, base_url="http://127.0.0.1").get("/health").json()
    assert body["source"] == "groww" and body["holdings"] == 5


def test_returns_cover_funds_stocks_and_the_whole_portfolio(dirs):
    holdings, groww_dir = dirs
    write_groww_xlsx(groww_dir / FILENAME)
    gs.write_orders(groww_dir / gs.ORDERS_FILE)
    gs.write_holdings(groww_dir / gs.HOLDINGS_FILE)
    network = fake_network([])
    network.update(splits=gs.fake_splits, ticker_for_isin=gs.fake_ticker, equity_history=gs.fake_history)
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir, **network)
    client = TestClient(app, base_url="http://127.0.0.1")

    body = client.get("/returns").json()
    report = client.get("/report").json()["report"]
    assert body["portfolio"]["xirr_pct"] == report["totals"]["portfolio_xirr_pct"]
    assert body["portfolio"]["first_flow"] == "2024-04-05"

    funds = [r for r in body["holdings"] if r["kind"] == "mf"]
    stocks = [r for r in body["holdings"] if r["kind"] == "stock"]
    assert {r["amfi_code"] for r in funds} == {"101", "201", "301"}
    assert stocks and all(r["ticker"] and r["aliases"] for r in stocks)
    # Every figure matches the report row for the same holding.
    by_name = {h["name"]: h["xirr_pct"] for h in report["holdings"]}
    assert all(by_name[r["name"]] == r["xirr_pct"] for r in body["holdings"])
    # A stock received in a demerger has a cost, so it has a return of its own.
    child = next(r for r in stocks if r["name"].upper().startswith("CHILD"))
    assert child["xirr_pct"] is not None


def test_returns_never_leak_a_pan(client):
    assert not PAN.search(client.get("/returns").text)


# --- Uploading reports -------------------------------------------------------------

import base64  # noqa: E402


def _b64(path) -> str:
    return base64.b64encode(path.read_bytes()).decode()


def _report(tmp_path, name, writer, **kwargs):
    path = tmp_path / "downloads" / name
    path.parent.mkdir(exist_ok=True)
    writer(path, **kwargs)
    return {"name": name, "content_b64": _b64(path)}


@pytest.fixture
def uploader(dirs):
    """An engine with no Groww reports yet: it starts on the demo."""
    holdings, groww_dir = dirs
    network = fake_network([])
    network.update(splits=gs.fake_splits, ticker_for_isin=gs.fake_ticker, equity_history=gs.fake_history)
    app = create_app(holdings_dir=holdings, groww_dir=groww_dir, **network)
    return TestClient(app, base_url="http://127.0.0.1"), groww_dir


def test_uploading_reports_switches_the_engine_to_them(uploader, tmp_path):
    client, groww_dir = uploader
    assert client.get("/health").json()["source"] == "demo"

    r = client.post("/groww/reports", json={"files": [
        _report(tmp_path, FILENAME, write_groww_xlsx),
        _report(tmp_path, gs.ORDERS_FILE, gs.write_orders),
        _report(tmp_path, gs.HOLDINGS_FILE, gs.write_holdings),
    ]})
    assert r.status_code == 200, r.text
    assert r.json()["source"] == "groww" and r.json()["holdings"] == 3 + 5
    assert client.get("/health").json()["source"] == "groww"          # no restart needed
    assert client.get("/groww/monthly").status_code == 200
    assert {p.name for p in groww_dir.glob("*.xlsx")} == {FILENAME, gs.ORDERS_FILE, gs.HOLDINGS_FILE}


def test_one_report_can_be_uploaded_on_its_own(uploader, tmp_path):
    client, _ = uploader
    r = client.post("/groww/reports", json={"files": [_report(tmp_path, FILENAME, write_groww_xlsx)]})
    assert r.status_code == 200 and r.json()["holdings"] == 3


def test_a_newer_report_replaces_the_old_one_which_is_kept(uploader, tmp_path):
    client, groww_dir = uploader
    client.post("/groww/reports", json={"files": [_report(tmp_path, FILENAME, write_groww_xlsx)]})
    newer = "Mutual_Funds_Order_History_01-04-2024_31-12-2026.xlsx"
    r = client.post("/groww/reports", json={"files": [_report(tmp_path, newer, write_groww_xlsx)]})
    assert r.status_code == 200
    assert [p.name for p in groww_dir.glob("*.xlsx")] == [newer]
    assert (groww_dir / "previous" / FILENAME).exists()


def test_a_second_download_of_the_same_file_keeps_groww_s_name(uploader, tmp_path):
    client, groww_dir = uploader
    file = _report(tmp_path, FILENAME, write_groww_xlsx)
    file["name"] = FILENAME.replace(".xlsx", " (1).xlsx")
    assert client.post("/groww/reports", json={"files": [file]}).status_code == 200
    assert [p.name for p in groww_dir.glob("*.xlsx")] == [FILENAME]


def test_a_file_that_is_not_a_groww_report_is_refused_by_name(uploader, tmp_path):
    client, groww_dir = uploader
    file = _report(tmp_path, "my_portfolio.xlsx", write_groww_xlsx)
    r = client.post("/groww/reports", json={"files": [file]})
    assert r.status_code == 422 and "not a Groww report" in r.json()["error"]
    assert not list(groww_dir.glob("*.xlsx"))


def test_a_path_in_the_file_name_cannot_escape_the_reports_folder(uploader, tmp_path):
    client, groww_dir = uploader
    file = _report(tmp_path, FILENAME, write_groww_xlsx)
    file["name"] = "../../" + FILENAME
    assert client.post("/groww/reports", json={"files": [file]}).status_code == 200
    assert (groww_dir / FILENAME).exists() and not (groww_dir.parent.parent / FILENAME).exists()


def test_a_report_with_the_wrong_contents_is_refused_and_nothing_changes(uploader, tmp_path):
    client, groww_dir = uploader
    client.post("/groww/reports", json={"files": [_report(tmp_path, FILENAME, write_groww_xlsx)]})
    before = client.get("/health").json()["loaded_at"]

    bad = _report(tmp_path, "Mutual_Funds_Order_History_01-04-2024_31-12-2026.xlsx", write_groww_xlsx,
                  header=("A", "B", "C", "D", "E", "F"))
    r = client.post("/groww/reports", json={"files": [bad]})
    assert r.status_code == 422 and "Mutual Funds order history" in r.json()["error"]
    assert [p.name for p in groww_dir.glob("*.xlsx")] == [FILENAME]
    assert client.get("/health").json()["loaded_at"] == before

    junk = {"name": FILENAME, "content_b64": base64.b64encode(b"not a spreadsheet").decode()}
    r = client.post("/groww/reports", json={"files": [junk]})
    assert r.status_code == 422 and "not an Excel file" in r.json()["error"]


def test_reports_that_do_not_reconcile_are_rolled_back(uploader, tmp_path):
    """Each file is fine on its own, but the orders no longer add up to the holdings."""
    client, groww_dir = uploader
    good = [_report(tmp_path, FILENAME, write_groww_xlsx),
            _report(tmp_path, gs.ORDERS_FILE, gs.write_orders),
            _report(tmp_path, gs.HOLDINGS_FILE, gs.write_holdings)]
    assert client.post("/groww/reports", json={"files": good}).status_code == 200
    kept = {p.name: p.read_bytes() for p in groww_dir.glob("*.xlsx")}

    short = _report(tmp_path, "Stocks_Order_History_0000000000_01-04-2024_31-12-2026.xlsx",
                    gs.write_orders, rows=gs.ORDERS[:1])
    r = client.post("/groww/reports", json={"files": [short]})
    assert r.status_code == 422 and "reconcile" in r.json()["error"]
    assert {p.name: p.read_bytes() for p in groww_dir.glob("*.xlsx")} == kept      # exactly as it was
    assert not list(groww_dir.glob(".*.replaced"))
    assert client.get("/health").json()["holdings"] == 3 + 5


def test_two_files_for_one_report_are_refused(uploader, tmp_path):
    client, _ = uploader
    a = _report(tmp_path, FILENAME, write_groww_xlsx)
    b = _report(tmp_path, "Mutual_Funds_Order_History_01-04-2024_31-12-2026.xlsx", write_groww_xlsx)
    r = client.post("/groww/reports", json={"files": [a, b]})
    assert r.status_code == 422 and "one of each" in r.json()["error"]


def test_a_web_page_cannot_upload_or_reload(uploader, tmp_path):
    """A page in the browser could reach 127.0.0.1; it must not be able to change the data."""
    client, groww_dir = uploader
    evil = {"origin": "https://example.com"}
    r = client.post("/groww/reports", json={"files": [_report(tmp_path, FILENAME, write_groww_xlsx)]}, headers=evil)
    assert r.status_code == 403 and not list(groww_dir.glob("*.xlsx"))
    assert client.post("/reload", json={}, headers=evil).status_code == 403
    assert client.get("/health", headers=evil).status_code == 200                 # reading is unchanged
