"""mfapi.in is intermittently slow; a single timeout must not lose a lookup."""

from __future__ import annotations

import pytest
import requests

from newfin import market


class FakeResponse:
    def __init__(self, payload):
        self.payload = payload

    def raise_for_status(self):
        return None

    def json(self):
        return self.payload


@pytest.fixture(autouse=True)
def no_sleep(monkeypatch):
    monkeypatch.setattr(market.time, "sleep", lambda _s: None)


def test_search_retries_after_a_timeout(monkeypatch):
    calls = []

    def flaky_get(url, params=None, timeout=None):
        calls.append(url)
        if len(calls) == 1:
            raise requests.Timeout("slow")
        return FakeResponse([{"schemeCode": 1, "schemeName": "X"}])

    monkeypatch.setattr(market.requests, "get", flaky_get)
    assert market.mfapi_search("x") == [{"schemeCode": 1, "schemeName": "X"}]
    assert len(calls) == 2


def test_gives_up_after_three_attempts(monkeypatch):
    calls = []

    def always_slow(url, params=None, timeout=None):
        calls.append(url)
        raise requests.ConnectionError("down")

    monkeypatch.setattr(market.requests, "get", always_slow)
    with pytest.raises(requests.ConnectionError):
        market.mfapi_search("x")
    assert len(calls) == 3


def test_http_errors_are_not_retried(monkeypatch):
    calls = []

    class NotFound(FakeResponse):
        def raise_for_status(self):
            raise requests.HTTPError("404")

    def get(url, params=None, timeout=None):
        calls.append(url)
        return NotFound(None)

    monkeypatch.setattr(market.requests, "get", get)
    with pytest.raises(requests.HTTPError):
        market.mfapi_search("x")
    assert len(calls) == 1


# --- price history is refreshed once a day -----------------------------------------


def _history_payload(day: str, nav: str):
    return {"status": "SUCCESS", "data": [{"date": day, "nav": nav}]}


def test_nav_history_is_refetched_on_a_new_day(monkeypatch):
    """The service runs for weeks. A series cached forever would leave the current
    month without a price once it was more than ten days old."""
    from datetime import date as real_date

    market._NAV_SERIES_CACHE.clear()
    payloads = [_history_payload("01-12-2026", "10.0"), _history_payload("02-12-2026", "11.0")]
    calls = []

    def fake_get(url, **_kwargs):
        calls.append(url)
        return FakeResponse(payloads[len(calls) - 1])

    monkeypatch.setattr(market, "_get", fake_get)
    first = market.nav_history("101")
    assert market.nav_history("101") is first and len(calls) == 1     # same day: cached

    class Tomorrow(real_date):
        @classmethod
        def today(cls):
            return real_date(2099, 1, 1)

    monkeypatch.setattr(market, "date", Tomorrow)
    assert real_date(2026, 12, 2) in market.nav_history("101") and len(calls) == 2


def test_yesterdays_history_is_kept_when_the_refetch_fails(monkeypatch):
    from datetime import date as real_date

    market._NAV_SERIES_CACHE.clear()
    market._NAV_SERIES_CACHE["101"] = (real_date(2000, 1, 1), {real_date(2026, 12, 1): 10.0})

    def down(url, **_kwargs):
        raise requests.ConnectionError("no network")

    monkeypatch.setattr(market, "_get", down)
    assert market.nav_history("101") == {real_date(2026, 12, 1): 10.0}
