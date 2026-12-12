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
    cas = tmp_path / "cas"
    holdings = tmp_path / "holdings"
    cas.mkdir()
    synth_holdings.write_all(holdings)
    return cas, holdings


@pytest.fixture
def client(dirs):
    cas, holdings = dirs
    app = create_app(source="demo", cas_dir=cas, holdings_dir=holdings)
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
    assert body["report"] == _expected_report(dirs[1])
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
    fund_holdings, _ = lookthrough.load_holdings_dir(dirs[1])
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
    cas, holdings = dirs
    app = create_app(source="demo", cas_dir=cas, holdings_dir=holdings)
    client = TestClient(app, base_url=f"http://{host}")
    r = client.get("/report")
    assert r.status_code == 403


@pytest.mark.parametrize("host", ["localhost:8765", "127.0.0.1", "[::1]:8765"])
def test_loopback_names_are_accepted(dirs, host):
    cas, holdings = dirs
    app = create_app(source="demo", cas_dir=cas, holdings_dir=holdings)
    r = TestClient(app, base_url=f"http://{host}").get("/health")
    assert r.status_code == 200


def test_no_pan_in_any_response(client):
    bodies = [client.get("/health").text, client.get("/report").text,
              client.get("/tools").text]
    bodies += [client.post(f"/tools/{t}", json={"arguments": {}}).text
               for t in ("harvest_plan", "missed_sip_audit", "plan_type_audit")]
    for body in bodies:
        assert not PAN.search(body)


def test_cas_source_without_a_password_is_a_clear_503(dirs, monkeypatch):
    monkeypatch.delenv("CAS_PASSWORD", raising=False)
    cas, holdings = dirs
    app = create_app(source="cas", cas_dir=cas, holdings_dir=holdings)
    r = TestClient(app, base_url="http://127.0.0.1").get("/health")
    assert r.status_code == 503
    assert "CAS_PASSWORD" in r.json()["error"]


def test_auto_source_falls_back_to_demo_without_statements(dirs, monkeypatch):
    monkeypatch.delenv("PEAK_ENGINE_SOURCE", raising=False)
    cas, holdings = dirs
    app = create_app(cas_dir=cas, holdings_dir=holdings)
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
