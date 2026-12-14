"""Asset classes from names. Every case here was misclassified by plain keyword
matching, which put sector funds in "other" and bond index funds in equity."""

from __future__ import annotations

import pytest

from newfin.classify import classify, classify_listed
from newfin.models import AssetClass as A


@pytest.mark.parametrize("name,expected", [
    ("Zeta Technology Fund Direct Growth", A.EQUITY),
    ("Zeta Infrastructure Fund Direct Growth", A.EQUITY),
    ("Zeta PSU Equity Fund Direct Growth", A.EQUITY),
    ("Zeta Pharma Fund Direct Growth", A.EQUITY),
    ("Zeta Top 100 Fund Direct Growth", A.EQUITY),
    ("Zeta Value Discovery Fund Direct Growth", A.EQUITY),
    ("Zeta Mid-Cap Opportunities Fund Direct Growth", A.EQUITY),
    ("Zeta Emerging Equities Fund Direct Growth", A.EQUITY),
    ("Zeta Nifty 50 Index Fund Direct Growth", A.EQUITY),
    ("Zeta Banking & Financial Services Fund Direct Growth", A.EQUITY),
    ("Zeta Equity & Debt Fund Direct Growth", A.HYBRID),
    ("Zeta Balanced Advantage Fund Direct Growth", A.HYBRID),
    ("Zeta Equity Savings Fund Direct Growth", A.HYBRID),
    ("Zeta Savings Fund Direct Growth", A.DEBT),
    ("Zeta Banking & PSU Debt Fund Direct Growth", A.DEBT),
    ("Zeta Nifty SDL Apr 2027 Index Fund Direct Growth", A.DEBT),
    ("Zeta G-Sec Index Fund Direct Growth", A.DEBT),
    ("Zeta Corporate Bond Fund Direct Growth", A.DEBT),
    ("Zeta Liquid Fund Direct Growth", A.DEBT),
    ("Zeta US Technology Equity FoF Direct Growth", A.INTERNATIONAL),
    ("Zeta US Total Stock Market FoF Direct Growth", A.INTERNATIONAL),
    ("Zeta NYSE FANG+ ETF FoF Direct Growth", A.INTERNATIONAL),
    ("Zeta Nasdaq 100 FoF Direct Growth", A.INTERNATIONAL),
    ("Zeta Gold ETF FoF Direct Growth", A.GOLD),
    ("Zeta Silver ETF FoF Direct Growth", A.GOLD),
])
def test_fund_names(name, expected):
    assert classify(name) == expected


def test_a_name_that_says_nothing_is_not_guessed():
    assert classify("Zeta Commodities Fund Direct Growth") == A.OTHER
    assert classify("Zeta Fund") == A.OTHER


@pytest.mark.parametrize("name,expected", [
    ("Reliance Industries Ltd", A.EQUITY),
    ("Zeta Nifty 50 ETF", A.EQUITY),
    ("Zeta Gold BeES", A.GOLD),
    ("Zeta Silver ETF", A.GOLD),
    ("Zeta Liquid BeES", A.DEBT),
    ("Zeta Bharat Bond ETF April 2030", A.DEBT),
])
def test_exchange_traded_names(name, expected):
    assert classify_listed(name) == expected
