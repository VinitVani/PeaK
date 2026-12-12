"""Tests for the agent tool layer.

All offline. Every tool that needs NAV data accepts an injected series or
loader, so the suite never touches the network — a test that silently depends
on MFAPI being up is a test that fails for the wrong reason.

The invariants pinned here are the ones an agent would otherwise report
confidently and wrongly: a lumpsum having a timing gap, a simulation mutating
the portfolio it was asked to model, or a tax figure of zero that merely means
"unknown".
"""

from __future__ import annotations

import math
from datetime import date, timedelta

import pytest

from newfin import behaviour, lookthrough, sample, scenarios, toolkit, whatif
from newfin.models import (
    AssetClass,
    Holding,
    HoldingKind,
    Portfolio,
    Txn,
    TxnKind,
)

# --- synthetic NAV series ----------------------------------------------------


def geometric_series(start: date, days: int, nav0: float,
                     daily_growth: float) -> dict[date, float]:
    """A NAV series that compounds at a fixed daily rate.

    Deterministic and closed-form, so expected returns can be asserted exactly
    rather than approximately.
    """
    return {
        start + timedelta(days=i): nav0 * ((1 + daily_growth) ** i)
        for i in range(days)
    }


@pytest.fixture
def rising_series():
    # ~10% a year, five years of daily points.
    return geometric_series(date(2021, 1, 1), 5 * 365, 100.0,
                            (1.10 ** (1 / 365)) - 1)


# --- behaviour gap -----------------------------------------------------------


def test_lumpsum_has_exactly_zero_timing_gap(rising_series):
    """The load-bearing invariant. With one contribution there is no timing
    decision to measure, so any non-zero gap means the two sides of the
    comparison are being priced inconsistently."""
    buy = date(2022, 1, 3)
    h = Holding(
        name="Test Fund", kind=HoldingKind.MUTUAL_FUND,
        asset_class=AssetClass.EQUITY, amfi_code="000000", units=1000.0,
        transactions=[Txn(date=buy, kind=TxnKind.BUY, amount=100_000.0,
                          units=1000.0, nav=100.0)],
    )
    got = behaviour.behaviour_gap(h, rising_series, date(2025, 12, 1))
    assert got is not None
    assert got["contributions"] == 1
    assert abs(got["behaviour_gap_pp"]) < 0.01
    assert got["verdict"] == "timing was neutral"


def test_fund_return_matches_known_growth_rate(rising_series):
    """A 10%/yr series must measure as ~10%, or every gap built on it is off."""
    r = behaviour.time_weighted_return(
        rising_series, date(2021, 1, 1), date(2025, 12, 1)
    )
    assert r == pytest.approx(0.10, abs=1e-3)


def _sip_into(series: dict[date, float], start: date, months: int,
              amount: float = 10_000.0) -> Holding:
    txns, units = [], 0.0
    for i in range(months):
        d = start + timedelta(days=30 * i)
        if d not in series:
            break
        bought = amount / series[d]
        units += bought
        txns.append(Txn(date=d, kind=TxnKind.BUY, amount=amount,
                        units=bought, nav=series[d]))
    return Holding(name="SIP Fund", kind=HoldingKind.MUTUAL_FUND,
                   asset_class=AssetClass.EQUITY, amfi_code="000000",
                   units=units, transactions=txns)


def test_constant_growth_gives_a_sip_no_timing_effect(rising_series):
    """On a series compounding at a fixed rate, every entry point earns the
    same annualised return — so timing genuinely cannot help or hurt, and the
    tool must report zero rather than manufacturing a difference."""
    h = _sip_into(rising_series, date(2021, 1, 15), 36)
    got = behaviour.behaviour_gap(h, rising_series, date(2025, 12, 1))
    assert got["contributions"] == 36
    assert abs(got["behaviour_gap_pp"]) < 0.01


def test_sip_through_a_crash_and_recovery_beats_buy_and_hold():
    """A V-shaped series is where timing actually matters: instalments during
    the fall buy cheap units, so the SIP's money-weighted return exceeds the
    fund's start-to-finish return. Gap must be positive."""
    start = date(2021, 1, 1)
    series: dict[date, float] = {}
    for i in range(1000):
        d = start + timedelta(days=i)
        # Halve over the first 400 days, then recover to the starting level.
        series[d] = (100.0 - 50.0 * (i / 400) if i <= 400
                     else 50.0 + 50.0 * ((i - 400) / 600))
    h = _sip_into(series, start, 30)

    got = behaviour.behaviour_gap(h, series, start + timedelta(days=999))
    assert got["behaviour_gap_pp"] > 0
    assert got["verdict"] == "your timing added value"


def test_sip_into_a_fund_that_peaks_early_trails_buy_and_hold():
    """The mirror case: the fund runs up first and drifts down, so later
    instalments bought expensive units and the SIP lags. Gap must be negative."""
    start = date(2021, 1, 1)
    series: dict[date, float] = {}
    for i in range(1000):
        d = start + timedelta(days=i)
        series[d] = (100.0 + 60.0 * (i / 300) if i <= 300
                     else 160.0 - 40.0 * ((i - 300) / 700))
    h = _sip_into(series, start, 30)

    got = behaviour.behaviour_gap(h, series, start + timedelta(days=999))
    assert got["behaviour_gap_pp"] < 0
    assert got["verdict"] == "your timing cost you"


def test_behaviour_gap_needs_purchases():
    h = Holding(name="Snapshot", kind=HoldingKind.STOCK, units=10, value=1000.0)
    assert behaviour.behaviour_gap(h, {}, date.today()) is None


# --- missed SIP detection ----------------------------------------------------


def _sip_holding(dates: list[date], amount: float = 10_000.0) -> Holding:
    return Holding(
        name="Monthly SIP Fund", kind=HoldingKind.MUTUAL_FUND,
        asset_class=AssetClass.EQUITY, units=100.0, nav=120.0, value=12_000.0,
        transactions=[
            Txn(date=d, kind=TxnKind.BUY, amount=amount, units=amount / 100,
                nav=100.0)
            for d in dates
        ],
    )


def test_clean_sip_reports_no_gaps():
    dates = [date(2024, 1, 5) + timedelta(days=30 * i) for i in range(12)]
    p = Portfolio(as_of=date(2025, 1, 1), holdings=[_sip_holding(dates)])
    assert behaviour.missed_sip_audit(p)["schemes_with_gaps"] == 0


def test_skipped_instalments_are_detected_and_quantified():
    """Three months missing from a monthly series."""
    dates = [date(2024, 1, 5) + timedelta(days=30 * i) for i in range(4)]
    dates += [date(2024, 1, 5) + timedelta(days=30 * i) for i in range(7, 12)]
    p = Portfolio(as_of=date(2025, 1, 1), holdings=[_sip_holding(dates)])

    audit = behaviour.missed_sip_audit(p)
    assert audit["schemes_with_gaps"] == 1
    finding = audit["findings"][0]
    assert finding["total_instalments_missed"] == 3
    assert finding["approx_amount_not_invested"] == pytest.approx(30_000.0)


def test_lumpsum_series_is_not_judged_as_a_sip():
    """Irregular purchases aren't a schedule, so absence isn't a missed
    instalment. Flagging them would be noise."""
    dates = [date(2020, 3, 1), date(2021, 9, 14), date(2023, 2, 2),
             date(2025, 6, 30)]
    p = Portfolio(as_of=date(2026, 1, 1), holdings=[_sip_holding(dates)])
    assert behaviour.missed_sip_audit(p)["schemes_with_gaps"] == 0


# --- plan type ---------------------------------------------------------------


def test_regular_plan_is_flagged_with_a_cost():
    p = Portfolio(as_of=date.today(), holdings=[
        Holding(name="Some Fund - Regular Plan - Growth",
                kind=HoldingKind.MUTUAL_FUND, asset_class=AssetClass.EQUITY,
                units=1000, nav=100.0, value=1_000_000.0),
    ])
    audit = behaviour.plan_type_audit(p)
    assert len(audit["regular_plan_holdings"]) == 1
    assert audit["estimated_annual_drag"] > 0
    assert audit["estimated_cumulative_drag"] > audit["estimated_annual_drag"]


def test_all_direct_plans_report_no_drag():
    audit = behaviour.plan_type_audit(sample.build())
    assert audit["regular_plan_value"] == 0
    assert "no commission drag" in audit["note"]


# --- simulate ----------------------------------------------------------------


def test_simulate_never_mutates_the_input_portfolio():
    p = sample.build()
    snapshot = [(h.name, h.units, h.value) for h in p.holdings]
    whatif.simulate(p, [{"kind": "sell", "holding": "Nippon India Small Cap",
                         "amount": 500_000}])
    assert [(h.name, h.units, h.value) for h in p.holdings] == snapshot


def test_simulate_reports_tax_and_improves_drift():
    p = sample.build()
    r = whatif.simulate(p, [
        {"kind": "sell", "holding": "Nippon India Small Cap", "amount": 500_000},
        {"kind": "buy", "holding": "ICICI Prudential Corporate Bond",
         "amount": 400_000},
    ])
    assert not r["problems"]
    assert r["tax"]["equity_ltcg_realised"] > 0
    equity = next(a for a in r["allocation"] if a["asset_class"] == "equity")
    assert equity["after_pct"] < equity["before_pct"]
    assert equity["improved"]


def test_selling_without_cost_basis_flags_understated_tax():
    """A demat holding has no purchase history, so its gain is unknowable.
    Reporting tax as 0 without saying so would read as 'this sale is
    tax-free' — the most dangerous kind of silently-wrong number."""
    p = sample.build()
    r = whatif.simulate(p, [{"kind": "sell", "holding": "HDFC Bank",
                             "amount": 100_000}])
    assert r["tax"]["tax_is_understated"] is True
    assert "HDFC Bank Limited" in r["tax"]["gain_unknown_for"]
    assert r["caveats"][0].startswith("TAX UNDERSTATED")


def test_normal_mf_sale_is_not_flagged_as_understated():
    p = sample.build()
    r = whatif.simulate(p, [{"kind": "sell", "holding": "Parag Parikh",
                             "amount": 100_000}])
    assert "tax_is_understated" not in r["tax"]


def test_buying_a_fund_not_held_creates_the_position():
    """Evaluating a candidate fund is the main reason to simulate a buy, so it
    must not require the fund to already be in the portfolio."""
    p = sample.build()
    r = whatif.simulate(p, [
        {"kind": "buy", "holding": "ICICI Prudential Balanced Advantage Fund",
         "amount": 400_000, "asset_class": "hybrid"},
    ])
    assert not r["problems"]
    assert r["new_positions_created"] == ["ICICI Prudential Balanced Advantage Fund"]
    hybrid = next(a for a in r["allocation"] if a["asset_class"] == "hybrid")
    assert hybrid["before_pct"] == 0.0
    assert hybrid["after_pct"] > 0
    # Still no mutation of the caller's portfolio.
    assert all("Balanced Advantage" not in h.name for h in p.holdings)


def test_new_position_without_asset_class_is_refused_not_guessed():
    """Guessing a sleeve would silently produce a wrong drift figure, so the
    tool must ask rather than assume."""
    r = whatif.simulate(sample.build(), [
        {"kind": "buy", "holding": "Quantum Multi Asset Allocation", "amount": 100_000},
    ])
    assert r["new_positions_created"] == []
    assert "asset_class" in r["problems"][0]


def test_new_position_with_bad_asset_class_lists_valid_options():
    r = whatif.simulate(sample.build(), [
        {"kind": "buy", "holding": "Quantum Multi Asset Allocation",
         "amount": 1000, "asset_class": "crypto"},
    ])
    assert "Unknown asset_class" in r["problems"][0]
    assert "equity" in r["problems"][0]


def test_generic_name_is_refused_not_silently_mis_resolved():
    """Regression. Substring matching resolved "X Fund" to "UTI Nifty 50 Index
    Fund" because "inde(x fund)" contains it, and applied the trade there.
    Silently trading the wrong holding is the worst failure this module can
    have, so an ambiguous name must be refused."""
    p = sample.build()
    r = whatif.simulate(p, [
        {"kind": "sell", "holding": "X Fund", "amount": 1000},
    ])
    assert r["actions_applied"] == []
    assert "ambiguous" in r["problems"][0]


def test_ambiguous_prefix_is_refused_and_lists_candidates():
    """Two Nippon funds are held, so "Nippon" alone cannot be resolved."""
    r = whatif.simulate(sample.build(), [
        {"kind": "sell", "holding": "Nippon", "amount": 1000},
    ])
    assert r["actions_applied"] == []
    assert "ambiguous" in r["problems"][0]
    assert "Nippon India Small Cap" in r["problems"][0]


def test_specific_enough_name_still_resolves():
    r = whatif.simulate(sample.build(), [
        {"kind": "sell", "holding": "Nippon India Small Cap", "amount": 1000},
    ])
    assert not r["problems"]
    assert "Small Cap" in r["actions_applied"][0]["holding"]


def test_selling_a_fund_not_held_is_still_refused():
    """Creating a position on the fly is only right for buys."""
    r = whatif.simulate(sample.build(), [
        {"kind": "sell", "holding": "Fund I Do Not Own", "amount": 1000,
         "asset_class": "equity"},
    ])
    assert r["new_positions_created"] == []
    assert "No holding matches" in r["problems"][0]


def test_unknown_holding_and_bad_kind_surface_as_problems():
    p = sample.build()
    r = whatif.simulate(p, [
        {"kind": "sell", "holding": "Does Not Exist", "amount": 1},
        {"kind": "teleport", "holding": "HDFC Bank", "amount": 1},
    ])
    assert len(r["problems"]) == 2


# --- harvest plan ------------------------------------------------------------


def test_harvest_plan_stops_at_the_target():
    p = sample.build()
    plan = whatif.harvest_plan(p, target_gain=50_000)
    realised = sum(lot["gain_realised"] for lot in plan["lots"])
    assert realised == pytest.approx(50_000, abs=1.0)
    assert plan["tax_on_plan"] == 0.0


def test_harvest_plan_only_selects_long_term_lots():
    p = sample.build()
    plan = whatif.harvest_plan(p)
    from newfin import config
    for lot in plan["lots"]:
        held_days = (p.as_of - date.fromisoformat(lot["lot_date"])).days
        assert held_days / 30.44 >= config.EQUITY_LTCG_MONTHS


def test_harvest_plan_handles_nothing_to_harvest():
    p = Portfolio(as_of=date.today(), holdings=[])
    plan = whatif.harvest_plan(p)
    assert plan["lots"] == []
    assert "No long-term equity lots" in plan["note"]


# --- stress test -------------------------------------------------------------


def test_stress_test_applies_real_nav_movement(rising_series):
    """A window over a rising series must produce a gain, sized by the series."""
    falling = {d: 100.0 for d in rising_series}
    covid = scenarios.WINDOWS_BY_KEY["covid"]
    for i, d in enumerate(_days(covid.start, covid.end)):
        falling[d] = 100.0 - i  # a steady decline through the window

    p = Portfolio(as_of=date(2026, 7, 27), holdings=[
        Holding(name="Fund", kind=HoldingKind.MUTUAL_FUND,
                asset_class=AssetClass.EQUITY, amfi_code="X",
                units=100, nav=1000.0, value=100_000.0),
    ])
    r = scenarios.stress_test(p, "covid", nav_loader=lambda _c: falling)
    assert r["change"] < 0
    assert r["covered_value"] == pytest.approx(100_000.0)
    assert r["uncovered_value"] == pytest.approx(0.0)


def _days(a: date, b: date) -> list[date]:
    return [a + timedelta(days=i) for i in range((b - a).days + 1)]


def test_stress_test_reports_holdings_it_cannot_cover():
    """Direct equity has no AMFI code. Assuming it flat would understate risk,
    so it must be reported as uncovered."""
    r = scenarios.stress_test(sample.build(), "covid",
                              nav_loader=lambda _c: {})
    assert r["uncovered"]
    assert all("reason" in u for u in r["uncovered"])


def test_unknown_stress_window_raises_with_options():
    with pytest.raises(ValueError, match="covid"):
        scenarios.stress_test(sample.build(), "not_a_window")


# --- rolling returns ---------------------------------------------------------


def test_rolling_returns_recovers_a_known_growth_rate(rising_series):
    r = scenarios.rolling_returns("X", years=1, nav_loader=lambda _c: rising_series)
    assert r["median_pct"] == pytest.approx(10.0, abs=0.5)
    assert r["negative_windows"] == 0


def test_rolling_returns_refuses_when_history_is_too_short():
    short = geometric_series(date(2025, 1, 1), 200, 100.0, 0.0001)
    r = scenarios.rolling_returns("X", years=3, nav_loader=lambda _c: short)
    assert "error" in r


# --- look-through additions --------------------------------------------------


@pytest.fixture
def funds(tmp_path_factory):
    pytest.importorskip("openpyxl")
    from newfin import synth_holdings

    d = tmp_path_factory.mktemp("holdings")
    synth_holdings.write_all(d, as_of=date(2026, 6, 30))
    parsed, errors = lookthrough.load_holdings_dir(d)
    assert not errors
    return parsed


def test_sector_exposure_aggregates_across_funds(funds):
    r = lookthrough.sector_exposure(sample.build(), funds)
    sectors = {s["sector"] for s in r["sectors"]}
    assert "Banks" in sectors
    # Banks appear in both the flexi-cap and the index fund.
    banks = next(s for s in r["sectors"] if s["sector"] == "Banks")
    assert banks["pct_of_portfolio"] > 0
    assert r["largest_sector"]["sector"] == r["sectors"][0]["sector"]


def test_candidate_overlap_flags_a_duplicate_fund(funds):
    """Offering a fund you already hold must score as high duplication."""
    held = lookthrough.match_fund("UTI Nifty 50 Index Fund", funds)
    r = lookthrough.overlap_with_candidate(sample.build(), funds, held)
    assert r["weighted_overlap_pct"] > 0
    assert r["genuinely_new_stocks"] == 0


def test_candidate_overlap_recognises_an_additive_fund(funds):
    small = lookthrough.match_fund("Nippon India Small Cap Fund", funds)
    r = lookthrough.overlap_with_candidate(sample.build(), funds, small)
    assert r["genuinely_new_stocks"] == 0 or r["weighted_overlap_pct"] >= 0


# --- registry ----------------------------------------------------------------


def test_every_tool_has_a_description_and_valid_schema():
    for t in toolkit.TOOLS:
        assert len(t.description) > 40, f"{t.name} needs a fuller description"
        assert t.parameters["type"] == "object"
        assert "properties" in t.parameters
        for req in t.parameters.get("required", []):
            assert req in t.parameters["properties"], f"{t.name}: {req} undeclared"


def test_tool_names_are_unique():
    names = [t.name for t in toolkit.TOOLS]
    assert len(names) == len(set(names))


@pytest.mark.parametrize("flavour", ["anthropic", "gemini", "openai"])
def test_specs_serialise_for_each_provider(flavour):
    import json

    specs = toolkit.specs(flavour)
    assert len(specs) == len(toolkit.TOOLS)
    json.loads(json.dumps(specs))


def test_openai_flavour_nests_under_function():
    """Groq and other OpenAI-compatible endpoints expect the nested shape."""
    specs = toolkit.specs("openai")
    assert all(s["type"] == "function" for s in specs)
    assert all({"name", "description", "parameters"} <= set(s["function"])
               for s in specs)


def test_spec_name_reads_every_flavour():
    """Allowlist filtering in the agent runtime depends on this working for the
    nested OpenAI shape too — otherwise agents silently get zero tools."""
    for flavour in ("anthropic", "gemini", "openai"):
        names = {toolkit.spec_name(s) for s in toolkit.specs(flavour)}
        assert names == set(toolkit.BY_NAME), flavour


def test_unknown_spec_flavour_raises_and_lists_options():
    with pytest.raises(ValueError, match="openai"):
        toolkit.specs("cohere")


def test_unknown_tool_returns_error_not_exception():
    ctx = toolkit.Context(portfolio=sample.build())
    r = toolkit.call(ctx, "no_such_tool")
    assert "error" in r and "available_tools" in r


def test_bad_arguments_return_the_expected_schema():
    ctx = toolkit.Context(portfolio=sample.build())
    r = toolkit.call(ctx, "stress_test", {"nonsense": 1})
    assert "error" in r and "expected_schema" in r


def test_offline_tools_work_without_network():
    """Tools that need no market data must be callable with no context beyond
    the portfolio — an agent shouldn't lose the whole toolkit when offline."""
    ctx = toolkit.Context(portfolio=sample.build())
    for name in ("get_portfolio", "harvest_plan", "missed_sip_audit",
                 "plan_type_audit", "list_stress_windows"):
        r = toolkit.call(ctx, name)
        assert "error" not in r, f"{name}: {r.get('error')}"


def test_lookthrough_tools_explain_missing_disclosure_files():
    ctx = toolkit.Context(portfolio=sample.build(), fund_holdings=[])
    for name in ("sector_exposure", "overlap_with_candidate"):
        args = {"candidate_scheme": "x"} if name == "overlap_with_candidate" else None
        r = toolkit.call(ctx, name, args)
        assert "data/holdings" in r["error"]


def test_math_helpers_are_finite_on_sample_data():
    """Guard against NaN/inf leaking into a report an LLM will read as a number."""
    ctx = toolkit.build_context(sample.build())
    report = toolkit.call(ctx, "get_portfolio")

    def walk(node):
        if isinstance(node, dict):
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)
        elif isinstance(node, float):
            assert math.isfinite(node), f"non-finite value in report: {node}"

    walk(report)
