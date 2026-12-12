"""Tests for provider selection and currency formatting.

No network calls — provider selection is pure logic over environment variables,
and that logic is what decides whether a run works or fails confusingly.
"""

from __future__ import annotations

import pytest

from newfin import advisor, providers
from newfin.analytics import inr


@pytest.fixture(autouse=True)
def clean_env(monkeypatch):
    """Isolate from the developer's real .env, which config loads at import."""
    for var in ("ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
                "GROQ_API_KEY", "NEWFIN_PROVIDER", "NEWFIN_CLAUDE_MODEL",
                "NEWFIN_GEMINI_MODEL", "NEWFIN_GROQ_MODEL"):
        monkeypatch.delenv(var, raising=False)


# --- selection ---------------------------------------------------------------


def test_no_keys_raises_with_actionable_message():
    with pytest.raises(providers.ProviderError, match="No LLM API key"):
        providers.resolve()


def test_gemini_selected_when_only_gemini_key_present(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    assert providers.resolve().name == "gemini"


def test_claude_selected_when_only_anthropic_key_present(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    assert providers.resolve().name == "claude"


def test_claude_wins_when_both_keys_present(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    assert providers.resolve().name == "claude"


def test_groq_selected_when_only_groq_key_present(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    assert providers.resolve().name == "groq"


def test_groq_is_last_in_precedence(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    assert providers.resolve().name == "gemini"
    assert providers.available() == ["gemini", "groq"]


def test_groq_paces_on_tokens_not_requests(monkeypatch):
    """Groq allows 1,000 requests/day but only ~12k tokens/minute, so the
    binding limit is tokens — request spacing would be the wrong mechanism."""
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test")
    p = providers.resolve("groq")
    assert p.limiter.min_interval_s == 0.0
    assert p.bucket.tokens_per_minute > 0


def test_groq_missing_key_fails_on_session(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    with pytest.raises(providers.ProviderError, match="GROQ_API_KEY"):
        providers.resolve("groq").session("sys", None)


def test_explicit_env_override_beats_key_precedence(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("NEWFIN_PROVIDER", "gemini")
    assert providers.resolve().name == "gemini"


def test_explicit_argument_beats_env(monkeypatch):
    monkeypatch.setenv("NEWFIN_PROVIDER", "gemini")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    assert providers.resolve("claude").name == "claude"


def test_unknown_provider_lists_the_valid_options(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    with pytest.raises(providers.ProviderError, match="claude"):
        providers.resolve("openai")


def test_google_api_key_is_accepted_as_an_alias(monkeypatch):
    """google-genai's own convention is GOOGLE_API_KEY."""
    monkeypatch.setenv("GOOGLE_API_KEY", "AIza-test")
    assert "gemini" in providers.available()


def test_model_overrides_are_respected(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    monkeypatch.setenv("NEWFIN_GEMINI_MODEL", "gemini-3.1-pro-preview")
    assert providers.resolve().model == "gemini-3.1-pro-preview"


def test_missing_key_for_forced_provider_fails_on_generate(monkeypatch):
    """Resolving succeeds (the name is valid) but generating must fail clearly
    rather than sending an unauthenticated request."""
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    backend = providers.resolve("claude")
    with pytest.raises(providers.ProviderError, match="ANTHROPIC_API_KEY"):
        backend.generate("sys", "prompt")


# --- cost estimation ---------------------------------------------------------


def test_cost_estimate_has_rates_for_claude(monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    est = advisor.estimate_cost({"totals": {"value": 1}}, provider="claude")
    assert est["provider"] == "claude"
    assert est["approx_usd"] > 0


def test_cost_estimate_reports_no_invented_rate_for_gemini(monkeypatch):
    """Better to say nothing than to publish a made-up price."""
    monkeypatch.setenv("GEMINI_API_KEY", "AIza-test")
    est = advisor.estimate_cost({"totals": {"value": 1}}, provider="gemini")
    assert "approx_usd" not in est
    assert "free tier" in est["note"]


# --- currency formatting -----------------------------------------------------


@pytest.mark.parametrize("value,expected", [
    (0, "₹0"),
    (999, "₹999"),
    (1000, "₹1,000"),
    (99999, "₹99,999"),
    (100000, "₹1,00,000"),            # 1 lakh
    (1418514.32, "₹14,18,514"),       # the observed LLM failure case
    (4541156.41, "₹45,41,156"),
    (10000000, "₹1,00,00,000"),       # 1 crore
    (45411564100, "₹45,41,15,64,100"),
    (-17949, "-₹17,949"),
])
def test_indian_digit_grouping(value, expected):
    assert inr(value) == expected


def test_inr_passes_none_through():
    assert inr(None) is None


def test_report_carries_preformatted_currency():
    """The prompt instructs the model to copy these verbatim, so they must
    actually be present."""
    from newfin import analytics, sample

    rpt = analytics.build_report(sample.build())
    assert rpt["totals"]["value_inr"].startswith("₹")
    assert rpt["tax"]["summary_inr"]["equity_ltcg_inr"].startswith("₹")
    assert all(h["value_inr"].startswith("₹") for h in rpt["holdings"])


def test_prompt_forbids_self_formatting_currency():
    """Pins the guardrail that fixed the grouping bug."""
    assert "_inr" in advisor.SYSTEM
    assert "Never group digits yourself" in advisor.SYSTEM


# --- reasoning-model output --------------------------------------------------


@pytest.mark.parametrize("raw,expected", [
    ("<think>internal plan</think>Real answer.", "Real answer."),
    ("Before<think>mid</think>After", "BeforeAfter"),
    ("<think>truncated with no closing tag", ""),
    ("No reasoning at all.", "No reasoning at all."),
    ('<think>deciding</think>{"specialists":[]}', '{"specialists":[]}'),
    ("<THINK>upper case</THINK>Answer", "Answer"),
])
def test_inline_reasoning_is_stripped(raw, expected):
    """Regression. qwen3.6 on Groq emits its chain of thought inside `content`
    rather than the separate `reasoning` field. Unstripped it leaked verbatim
    into the user-facing answer, and made the planner's reply unparseable
    because that must be a bare JSON object."""
    assert providers.strip_reasoning(raw) == expected


def test_planner_json_survives_a_reasoning_preamble():
    """The specific failure: the planner returned valid JSON wrapped in
    <think>, the crew could not parse it, and fell back to keyword routing."""
    from newfin import crew

    raw = '<think>Which specialists?</think>{"specialists":[{"name":"tax","task":"x"}]}'
    assert crew._parse_json(providers.strip_reasoning(raw)) == {
        "specialists": [{"name": "tax", "task": "x"}]
    }


def test_every_rupee_field_has_a_preformatted_sibling():
    """Regression. The agent run wrote ₹441,595.50 with Western grouping
    because `allocation[].value` had no `_inr` sibling to copy, so the model
    formatted it itself — the exact failure the `_inr` convention exists to
    prevent. Any rupee field without one is an invitation to repeat it."""
    from newfin import analytics, sample

    report = analytics.build_report(sample.build())
    offenders = []

    def check(row: dict, where: str) -> None:
        for key, value in row.items():
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                continue
            if any(t in key for t in ("pct", "_pp", "days", "count", "tokens",
                                      "years", "stocks", "months")):
                continue
            if key.endswith("_inr") or f"{key}_inr" in row:
                continue
            offenders.append(f"{where}.{key}")

    check(report["totals"], "totals")
    for row in report["allocation"]:
        check(row, "allocation")
    for row in report["concentration"]:
        check(row, "concentration")

    assert not offenders, f"rupee fields with no _inr sibling: {offenders}"
