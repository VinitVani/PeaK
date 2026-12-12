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
