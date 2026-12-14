"""Asset class from a fund or security name.

Groww's reports carry names only, so this is the first answer for every
holding. For a mutual fund matched to its AMFI code, `market.refresh` then
replaces it with AMFI's own category, which is authoritative. A name that
matches nothing is `OTHER`: an honest "not classified", never a guess.

Order matters. Gold, debt-index and international names are checked before
the equity words, because "Nifty SDL Index Fund" is debt and "US Technology
Equity FoF" belongs in the international sleeve.
"""

from __future__ import annotations

import re

from .models import AssetClass

_GOLD = ("gold", "silver", "precious metal")
#: Debt names that also carry an equity-sounding word such as "index".
_DEBT_FIRST = ("sdl", "g sec", "gsec", "gilt", "bond", "crisil ibx", "target maturity")
_INTERNATIONAL = (
    "international", "global", "overseas", " us ", " usa ", "nasdaq", "s and p 500",
    "world", "emerging market", "developed market", "china", "europe", "japan",
    "taiwan", "hang seng", "fang", "nyse", "total stock market",
)
_HYBRID = (
    "hybrid", "balanced", "asset allocat", "multi asset", "arbitrage",
    "equity savings", "equity and debt", "debt and equity", "conservative",
    "retirement", "children",
)
_DEBT = (
    "debt", "liquid", "money market", "overnight", "ultra short", "short duration",
    "short term", "low duration", "medium duration", "long duration",
    "banking and psu", "credit risk", "income fund", "floater", "floating rate",
    "savings fund", "treasury", "fixed maturity",
)
_EQUITY = (
    "equity", "equities", "large cap", "largecap", "mid cap", "midcap", "small cap",
    "smallcap", "flexi cap", "flexicap", "multi cap", "multicap", "index", "nifty",
    "sensex", "elss", "tax saver", "value", "focused", "dividend yield", "contra",
    "bluechip", "blue chip", "technology", "digital", "pharma", "healthcare",
    "health care", "infrastructure", "psu", "banking", "financial services",
    "consumption", "consumer", "fmcg", "mnc", "opportunities", "top 100", "top 200",
    "momentum", "quality", "alpha", "thematic", "business cycle", "manufacturing",
    "innovation", "energy", "auto", "transportation", "esg", "special situations",
    " etf ", "bees",
)


def _normalise(name: str) -> str:
    text = name.lower().replace("&", " and ")
    return " " + re.sub(r"\s+", " ", re.sub(r"[^a-z0-9+ ]+", " ", text)).strip() + " "


def classify(name: str) -> AssetClass:
    """Asset class for a mutual fund, from its name."""
    text = _normalise(name)
    for words, asset_class in (
        (_GOLD, AssetClass.GOLD),
        (_DEBT_FIRST, AssetClass.DEBT),
        (_INTERNATIONAL, AssetClass.INTERNATIONAL),
        (_HYBRID, AssetClass.HYBRID),
        (_DEBT, AssetClass.DEBT),
        (_EQUITY, AssetClass.EQUITY),
    ):
        if any(w in text for w in words):
            return asset_class
    return AssetClass.OTHER


def classify_listed(name: str) -> AssetClass:
    """Asset class for something bought on the exchange: a share, or an ETF.

    Shares are equity. Gold, silver, liquid and bond ETFs trade like shares but
    are not, so their names decide.
    """
    text = _normalise(name)
    if any(w in text for w in _GOLD):
        return AssetClass.GOLD
    if any(w in text for w in (*_DEBT_FIRST, "liquid", "overnight", "money market")):
        return AssetClass.DEBT
    return AssetClass.EQUITY
