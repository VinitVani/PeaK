"""Tests for the agent runtime and crew orchestration.

Driven by a scripted fake provider — no network, no API key, deterministic. The
point is to test the *harness*, not the model: whether the loop terminates,
whether tool scoping is enforced, whether a failing agent degrades gracefully,
and whether the critic's verdict actually changes the output.

Those are the properties that make a multi-agent system safe. Model quality is
not testable here and is not what breaks.
"""

from __future__ import annotations

from dataclasses import dataclass, field

import pytest

from newfin import agent, agents, crew, lookthrough, providers, sample, synth_holdings, toolkit


# --- fake provider -----------------------------------------------------------


@dataclass
class ScriptedSession:
    """Replays a fixed list of turns, recording what it was sent."""
    script: list[providers.Turn]
    sent: list[dict] = field(default_factory=list)
    _i: int = 0

    def send(self, text=None, tool_results=None):
        self.sent.append({
            "text": text,
            "tool_results": [
                {"name": r.name, "content": r.content} for r in (tool_results or [])
            ],
        })
        if self._i >= len(self.script):
            # Terminal turn: no tool calls, so the loop must exit.
            return providers.Turn(text="(no more scripted turns)", tool_calls=[])
        turn = self.script[self._i]
        self._i += 1
        return turn


class FakeProvider:
    """Serves scripted sessions per agent name.

    A script value is either a flat list of turns (reused for every session
    that agent opens) or a list of lists — one script per invocation. The
    latter matters because `agent.run` opens a fresh session each time, so an
    agent invoked twice (the synthesiser, on revision) genuinely gets two
    independent sessions and must be able to answer differently.
    """
    name = "gemini"          # picks the 'gemini' tool-spec flavour
    model = "fake-model"

    def __init__(self, scripts: dict[str, list],
                 fail_for: set[str] | None = None):
        self.scripts = scripts
        self.fail_for = fail_for or set()
        self.sessions: dict[str, ScriptedSession] = {}
        self.all_sessions: list[tuple[str, ScriptedSession]] = []
        self.invocations: dict[str, int] = {}
        self.limiter = providers.RateLimiter(0.0)

    def _script_for(self, who: str) -> list[providers.Turn]:
        entry = self.scripts.get(who, [])
        n = self.invocations.get(who, 0)
        self.invocations[who] = n + 1
        if entry and isinstance(entry[0], list):
            return list(entry[min(n, len(entry) - 1)])
        return list(entry)

    def session(self, system: str, tools=None):
        # Identify the agent by a marker in its system prompt.
        who = "unknown"
        for name in list(agents.SPECIALISTS) + ["planner", "synthesis", "critic"]:
            if name == "planner" and "route" in system.lower():
                who = "planner"
                break
            if name == "synthesis" and "final answer" in system.lower():
                who = "synthesis"
                break
            if name == "critic" and "audit" in system.lower():
                who = "critic"
                break
            spec = agents.SPECIALISTS.get(name)
            if spec and spec.system == system:
                who = name
                break
        if who in self.fail_for:
            raise providers.ProviderError(f"simulated failure for {who}")
        sess = ScriptedSession(script=self._script_for(who))
        sess.tools_offered = [t["name"] for t in (tools or [])]  # type: ignore[attr-defined]
        self.sessions[who] = sess          # most recent, for simple assertions
        self.all_sessions.append((who, sess))
        return sess


def turn(text="", calls=()):
    return providers.Turn(
        text=text,
        tool_calls=[
            providers.ToolCall(id=f"c{i}", name=n, arguments=a)
            for i, (n, a) in enumerate(calls)
        ],
        input_tokens=100,
        output_tokens=50,
    )


@pytest.fixture
def ctx(tmp_path):
    # Generate synthetic AMC disclosures so look-through is exercised without
    # depending on whatever files happen to sit in the local data directory.
    synth_holdings.write_all(tmp_path)
    holdings, errors = lookthrough.load_holdings_dir(tmp_path)
    assert holdings and not errors
    return toolkit.Context(portfolio=sample.build(), fund_holdings=holdings)


# --- agent runtime -----------------------------------------------------------


def test_agent_executes_a_tool_and_returns_final_text(ctx):
    fake = FakeProvider({"tax": [
        turn(calls=[("harvest_plan", {})]),
        turn(text="You can harvest the full exemption."),
    ]})
    r = agent.run(agents.TAX_ANALYST, "check harvesting", ctx, fake)

    assert r.text == "You can harvest the full exemption."
    assert [c.tool for c in r.calls] == ["harvest_plan"]
    assert r.calls[0].ok
    assert r.stopped == "completed"


def test_tool_result_is_fed_back_to_the_model(ctx):
    fake = FakeProvider({"tax": [
        turn(calls=[("harvest_plan", {})]),
        turn(text="done"),
    ]})
    agent.run(agents.TAX_ANALYST, "task", ctx, fake)

    sent = fake.sessions["tax"].sent
    assert sent[0]["text"] == "task"
    results = sent[1]["tool_results"]
    assert len(results) == 1
    assert results[0]["name"] == "harvest_plan"
    # The real computed payload, not a stub.
    assert "exemption_target" in results[0]["content"]


def test_agent_only_sees_its_own_tools(ctx):
    fake = FakeProvider({"tax": [turn(text="ok")]})
    agent.run(agents.TAX_ANALYST, "task", ctx, fake)
    offered = set(fake.sessions["tax"].tools_offered)
    assert offered == set(agents.TAX_ANALYST.tools)
    assert "stress_test" not in offered


def test_out_of_scope_tool_is_refused_not_executed(ctx):
    """Scoping has to be enforced at the runtime, not merely by omitting the
    declaration — a model can still name a tool it wasn't offered."""
    fake = FakeProvider({"tax": [
        turn(calls=[("stress_test", {"window": "covid"})]),
        turn(text="I could not use that tool."),
    ]})
    r = agent.run(agents.TAX_ANALYST, "task", ctx, fake)

    rec = r.calls[0]
    assert rec.tool == "stress_test"
    assert not rec.ok and rec.error == "out of scope"
    payload = fake.sessions["tax"].sent[1]["tool_results"][0]["content"]
    assert "not available to you" in payload["error"]
    assert payload["your_tools"] == agents.TAX_ANALYST.tools


def test_failing_tool_is_recorded_and_reported_to_the_model(ctx):
    fake = FakeProvider({"risk": [
        turn(calls=[("stress_test", {"window": "not_a_window"})]),
        turn(text="that window does not exist"),
    ]})
    r = agent.run(agents.RISK_ANALYST, "task", ctx, fake)

    assert not r.calls[0].ok
    assert "Unknown window" in r.calls[0].error
    payload = fake.sessions["risk"].sent[1]["tool_results"][0]["content"]
    assert "error" in payload


def test_iteration_cap_terminates_a_runaway_loop(ctx):
    """A model that calls tools forever must be stopped and asked to conclude."""
    spec = agent.AgentSpec(
        name="tax", role="r", system=agents.TAX_ANALYST.system,
        tools=["harvest_plan"], max_iterations=3,
    )
    fake = FakeProvider({"tax": [turn(calls=[("harvest_plan", {})])] * 50})
    r = agent.run(spec, "task", ctx, fake)

    assert r.stopped == "iteration_cap"
    assert r.iterations == 3
    assert len(r.calls) < 50


def test_provider_failure_is_captured_not_raised(ctx):
    fake = FakeProvider({}, fail_for={"tax"})
    r = agent.run(agents.TAX_ANALYST, "task", ctx, fake)
    assert r.stopped == "provider_error"
    assert "simulated failure" in r.error


def test_toolless_agent_is_offered_no_tools(ctx):
    fake = FakeProvider({"synthesis": [turn(text="answer")]})
    r = agent.run(agents.SYNTHESISER, "task", ctx, fake)
    assert fake.sessions["synthesis"].tools_offered == []
    assert r.text == "answer"


def test_token_usage_accumulates_across_iterations(ctx):
    fake = FakeProvider({"tax": [
        turn(calls=[("harvest_plan", {})]),
        turn(calls=[("get_portfolio", {})]),
        turn(text="done"),
    ]})
    r = agent.run(agents.TAX_ANALYST, "task", ctx, fake)
    assert r.input_tokens == 300
    assert r.output_tokens == 150


# --- planning ----------------------------------------------------------------


def test_planner_json_is_parsed(ctx):
    fake = FakeProvider({"planner": [turn(text=
        '{"specialists":[{"name":"tax","task":"price the sale"},'
        '{"name":"risk","task":"check concentration"}]}')]})
    steps, reason = crew.plan("should i sell?", ctx, fake)
    assert reason is None
    assert [s["name"] for s in steps] == ["tax", "risk"]
    assert steps[0]["task"] == "price the sale"


def test_planner_json_in_a_code_fence_is_parsed(ctx):
    """Models fence JSON despite being told not to."""
    fake = FakeProvider({"planner": [turn(text=
        'Here is the plan:\n```json\n{"specialists":[{"name":"funds",'
        '"task":"compare"}]}\n```')]})
    steps, reason = crew.plan("q", ctx, fake)
    assert reason is None
    assert [s["name"] for s in steps] == ["funds"]


def test_unknown_specialist_names_are_dropped(ctx):
    fake = FakeProvider({"planner": [turn(text=
        '{"specialists":[{"name":"astrology","task":"x"},'
        '{"name":"tax","task":"y"}]}')]})
    steps, _ = crew.plan("q", ctx, fake)
    assert [s["name"] for s in steps] == ["tax"]


def test_duplicate_specialists_are_deduped(ctx):
    fake = FakeProvider({"planner": [turn(text=
        '{"specialists":[{"name":"tax","task":"a"},{"name":"tax","task":"b"}]}')]})
    steps, _ = crew.plan("q", ctx, fake)
    assert [s["name"] for s in steps] == ["tax"]


def test_garbage_plan_falls_back_to_keyword_routing(ctx):
    fake = FakeProvider({"planner": [turn(text="I think you should relax.")]})
    steps, reason = crew.plan(
        "Should I add HDFC BAF or ICICI BAF?", ctx, fake
    )
    assert reason is not None
    names = [s["name"] for s in steps]
    assert "portfolio" in names      # always included
    assert "funds" in names          # question names specific funds


def test_fallback_routing_picks_tax_for_tax_questions(ctx):
    fake = FakeProvider({"planner": [turn(text="nonsense")]})
    steps, _ = crew.plan("How much LTCG will I pay?", ctx, fake)
    assert "tax" in [s["name"] for s in steps]


def test_planner_provider_failure_still_yields_a_plan(ctx):
    fake = FakeProvider({}, fail_for={"planner"})
    steps, reason = crew.plan("should i rebalance?", ctx, fake)
    assert steps and reason


# --- crew --------------------------------------------------------------------


def _crew_provider(**extra):
    scripts = {
        "planner": [turn(text='{"specialists":[{"name":"tax","task":"price it"}]}')],
        "tax": [turn(calls=[("harvest_plan", {})]),
                turn(text="Harvesting ₹1,25,000 is available tax-free.")],
        "synthesis": [turn(text="Yes, harvest ₹1,25,000 now.")],
        "critic": [turn(text='{"verdict":"pass","problems":[],"note":"sound"}')],
    }
    scripts.update(extra)
    return FakeProvider(scripts)


def test_crew_produces_an_answer_end_to_end(ctx):
    r = crew.investigate("Should I harvest gains?", ctx, _crew_provider())
    assert r.answer == "Yes, harvest ₹1,25,000 now."
    assert [s["name"] for s in r.plan] == ["tax"]
    assert r.critique["verdict"] == "pass"
    assert not r.revised
    assert "harvest_plan" in r.tools_used


def test_critic_revision_replaces_the_answer(ctx):
    """The critic must be able to change the output, or it's decoration."""
    fake = _crew_provider(
        critic=[turn(text='{"verdict":"revise",'
                          '"problems":["the tax figure is not in the report"],'
                          '"note":"unsupported number"}')],
        # Two separate invocations: the draft, then the revision.
        synthesis=[[turn(text="Draft with a bad number.")],
                   [turn(text="Corrected answer without it.")]],
    )
    r = crew.investigate("q", ctx, fake)
    assert r.revised
    assert r.draft == "Draft with a bad number."
    assert r.answer == "Corrected answer without it."


def test_critic_pass_with_notes_does_not_revise(ctx):
    fake = _crew_provider(
        critic=[turn(text='{"verdict":"pass","problems":["minor wording"],'
                          '"note":"ok"}')])
    r = crew.investigate("q", ctx, fake)
    assert not r.revised
    assert r.critique["problems"] == ["minor wording"]


def test_verify_flag_skips_the_critic(ctx):
    fake = _crew_provider()
    r = crew.investigate("q", ctx, fake, verify=False)
    assert r.critique is None
    assert "critic" not in fake.sessions


def test_specialist_count_is_capped(ctx):
    fake = FakeProvider({
        "planner": [turn(text=
            '{"specialists":[{"name":"portfolio","task":"a"},'
            '{"name":"funds","task":"b"},{"name":"risk","task":"c"},'
            '{"name":"tax","task":"d"},{"name":"behaviour","task":"e"}]}')],
        "portfolio": [turn(text="p")],
        "funds": [turn(text="f")],
        "synthesis": [turn(text="answer")],
        "critic": [turn(text='{"verdict":"pass","problems":[]}')],
    })
    r = crew.investigate("q", ctx, fake, max_specialists=2)
    assert len(r.plan) == 2
    assert any("dropped specialists" in e for e in r.errors)


def test_one_failing_specialist_does_not_sink_the_run(ctx):
    fake = FakeProvider({
        "planner": [turn(text=
            '{"specialists":[{"name":"tax","task":"a"},'
            '{"name":"risk","task":"b"}]}')],
        "risk": [turn(text="Concentration is high.")],
        "synthesis": [turn(text="Answer from the surviving specialist.")],
        "critic": [turn(text='{"verdict":"pass","problems":[]}')],
    }, fail_for={"tax"})
    r = crew.investigate("q", ctx, fake)
    assert r.answer == "Answer from the surviving specialist."
    assert any("tax" in e for e in r.errors)


def test_all_specialists_failing_reports_honestly(ctx):
    """No findings must produce an explicit failure, never a confident answer
    invented by the synthesiser."""
    fake = FakeProvider({
        "planner": [turn(text='{"specialists":[{"name":"tax","task":"a"}]}')],
    }, fail_for={"tax"})
    r = crew.investigate("q", ctx, fake)
    assert "could not be completed" in r.answer
    assert r.errors


def test_synthesis_failure_falls_back_to_specialist_findings(ctx):
    fake = FakeProvider({
        "planner": [turn(text='{"specialists":[{"name":"tax","task":"a"}]}')],
        "tax": [turn(text="Harvest is available.")],
    }, fail_for={"synthesis"})
    r = crew.investigate("q", ctx, fake)
    assert "Harvest is available." in r.answer
    assert any("synthesis" in e for e in r.errors)


def test_findings_are_passed_to_the_synthesiser(ctx):
    fake = _crew_provider()
    crew.investigate("Should I harvest?", ctx, fake)
    sent = fake.sessions["synthesis"].sent[0]["text"]
    assert "Harvesting ₹1,25,000 is available tax-free." in sent
    assert 'source="tax"' in sent
    assert "harvest_plan" in sent      # tools used are attributed


def test_critic_receives_the_draft(ctx):
    fake = _crew_provider()
    crew.investigate("q", ctx, fake)
    assert "Yes, harvest ₹1,25,000 now." in fake.sessions["critic"].sent[0]["text"]


# --- definitions -------------------------------------------------------------


def test_every_specialist_tool_exists_in_the_registry():
    """A typo in an agent's tool list would silently shrink its capability."""
    for spec in agents.SPECIALISTS.values():
        for name in spec.tools:
            assert name in toolkit.BY_NAME, f"{spec.name}: unknown tool {name}"


def test_specialists_have_bounded_iterations_and_a_role():
    for spec in agents.SPECIALISTS.values():
        assert 0 < spec.max_iterations <= 10
        assert len(spec.role) > 20
        assert "must come from a tool result" in spec.system


def test_synthesiser_and_critic_cannot_invent_numbers():
    """The synthesiser has no tools by design; the critic may only read the
    report, never simulate or search."""
    assert agents.SYNTHESISER.tools == []
    assert agents.CRITIC.tools == ["get_portfolio"]


def test_planner_knows_every_specialist():
    for name in agents.SPECIALISTS:
        assert name in agents.PLANNER.system


# --- report scoping ----------------------------------------------------------


def test_every_specialist_scopes_its_report(ctx):
    """The full report is ~3,000 tokens; Groq's free tier caps tokens per
    MINUTE at 8,000. An unscoped agent blows that window mid-run, so each
    specialist must request only the sections it reads."""
    full = ctx.report
    for name, spec in agents.SPECIALISTS.items():
        assert spec.report_sections, f"{name} has no report_sections"
        scoped = ctx.scoped(spec.report_sections).report
        assert len(str(scoped)) < len(str(full)), name
        for section in spec.report_sections:
            assert section in scoped, f"{name} lost {section}"


def test_scoping_keeps_core_sections_and_flags_omissions(ctx):
    scoped = ctx.scoped(("tax",)).report
    for core in ("as_of", "totals", "warnings"):
        assert core in scoped
    assert "look_through" not in scoped
    assert "look_through" in scoped["_omitted_sections"]
    assert "another specialist" in scoped["_note"].lower()


def test_unscoped_context_returns_everything(ctx):
    assert "_omitted_sections" not in ctx.report
    assert "look_through" in ctx.report


def test_runtime_applies_the_spec_scope(ctx):
    """The scope must be enforced by the runtime, not merely declared."""
    fake = FakeProvider({"tax": [
        turn(calls=[("get_portfolio", {})]),
        turn(text="done"),
    ]})
    agent.run(agents.TAX_ANALYST, "task", ctx, fake)
    payload = fake.sessions["tax"].sent[1]["tool_results"][0]["content"]
    assert "tax" in payload
    assert "look_through" not in payload
