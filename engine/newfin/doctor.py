"""Provider and agent diagnostics.

Answers one question: can this provider actually drive the agent system? A
model that chats fluently but mishandles tool calls will fail in a way that
looks like bad analysis rather than a broken integration, so the checks below
escalate deliberately — a failure at level 2 makes levels 3+ meaningless.

  1 completion    does the API answer at all
  2 tool_call     does it emit a well-formed call when given a tool
  3 round_trip    does a tool RESULT reach it and change the answer
  4 chaining      does it call a second tool based on the first one's output
  5 scoping       does the runtime refuse a tool outside the agent's allowlist
  6 live_agent    a real specialist, real tools, real portfolio

Level 3 is the one that matters most. Emitting a tool call is easy; correctly
threading the result back into history is where provider integrations break,
and a model that can't do it will confidently answer from prior knowledge
instead.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field

from . import agent, agents, providers, toolkit


@dataclass
class Check:
    name: str
    passed: bool
    detail: str = ""
    seconds: float = 0.0
    skipped: bool = False


@dataclass
class Report:
    provider: str
    model: str
    checks: list[Check] = field(default_factory=list)

    @property
    def ok(self) -> bool:
        return all(c.passed or c.skipped for c in self.checks)

    @property
    def usable_for_agents(self) -> bool:
        """Levels 1-4 are the ones an agent depends on."""
        required = {"completion", "tool_call", "round_trip", "chaining"}
        return all(c.passed for c in self.checks if c.name in required)


#: Two toy tools with a deliberate dependency: the second needs an id that only
#: the first returns, so chaining cannot be faked by calling both at once.
_PROBE_TOOLS_RAW = [
    {
        "name": "lookup_fund_id",
        "description": "Look up the internal id of a fund by its name. Must be "
                       "called before get_fund_return.",
        "parameters": {
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
        },
    },
    {
        "name": "get_fund_return",
        "description": "Get a fund's annual return using the internal id from "
                       "lookup_fund_id.",
        "parameters": {
            "type": "object",
            "properties": {"fund_id": {"type": "string"}},
            "required": ["fund_id"],
        },
    },
]

#: Values chosen so they cannot come from the model's own knowledge.
_PROBE_ID = "FND-7731-ZX"
_PROBE_RETURN = "13.37"


def _probe_specs(flavour: str, only: set[str] | None = None) -> list[dict]:
    out = []
    for raw in _PROBE_TOOLS_RAW:
        if only and raw["name"] not in only:
            continue
        if flavour == "anthropic":
            out.append({"name": raw["name"], "description": raw["description"],
                        "input_schema": raw["parameters"]})
        elif flavour == "gemini":
            out.append(dict(raw))
        else:  # openai
            out.append({"type": "function", "function": dict(raw)})
    return out


def _flavour(provider_name: str) -> str:
    return {"gemini": "gemini", "claude": "anthropic",
            "groq": "openai"}.get(provider_name, "anthropic")


def run(provider: providers.Provider, live_agent: bool = True,
        ctx: toolkit.Context | None = None,
        trace=None) -> Report:
    """Run the diagnostic ladder against one provider."""
    report = Report(provider=provider.name, model=provider.model)
    flavour = _flavour(provider.name)

    def say(msg: str) -> None:
        if trace:
            trace(msg)

    def record(name: str, fn) -> Check:
        started = time.monotonic()
        try:
            passed, detail = fn()
        except Exception as exc:
            passed, detail = False, f"{type(exc).__name__}: {exc}"
        chk = Check(name, passed, str(detail)[:300], time.monotonic() - started)
        report.checks.append(chk)
        say(f"  {'ok  ' if passed else 'FAIL'} {name:12} {chk.seconds:5.1f}s  "
            f"{chk.detail[:70]}")
        return chk

    # --- 1. completion -------------------------------------------------------
    def completion():
        s = provider.session("Answer in one word.", None)
        turn = s.send("Reply with exactly: PONG")
        return ("PONG" in turn.text.upper(),
                f"text={turn.text.strip()[:40]!r}")

    if not record("completion", completion).passed:
        for name in ("tool_call", "round_trip", "chaining", "scoping",
                     "live_agent"):
            report.checks.append(Check(name, False, "skipped: no completion",
                                       skipped=True))
        return report

    # --- 2. tool_call --------------------------------------------------------
    holder: dict = {}

    def tool_call():
        s = provider.session(
            "You must use the provided tools. Never answer from memory.",
            _probe_specs(flavour, {"lookup_fund_id"}),
        )
        turn = s.send("What is the internal id of 'Bluewater Growth Fund'?")
        holder["session"] = s
        holder["turn"] = turn
        if not turn.tool_calls:
            return False, f"no tool call; said {turn.text[:60]!r}"
        call = turn.tool_calls[0]
        return (call.name == "lookup_fund_id",
                f"{call.name}({call.arguments})")

    if not record("tool_call", tool_call).passed:
        for name in ("round_trip", "chaining", "scoping", "live_agent"):
            report.checks.append(Check(name, False, "skipped: no tool call",
                                       skipped=True))
        return report

    # --- 3. round_trip -------------------------------------------------------
    def round_trip():
        s, turn = holder["session"], holder["turn"]
        results = [providers.ToolResult(id=c.id, name=c.name,
                                        content={"fund_id": _PROBE_ID})
                   for c in turn.tool_calls]
        final = s.send(tool_results=results)
        # The id is invented, so quoting it proves the result was actually read.
        return (_PROBE_ID in final.text,
                f"quoted id={_PROBE_ID in final.text}; text={final.text[:60]!r}")

    if not record("round_trip", round_trip).passed:
        for name in ("chaining", "scoping", "live_agent"):
            report.checks.append(Check(name, False, "skipped: round trip failed",
                                       skipped=True))
        return report

    # --- 4. chaining ---------------------------------------------------------
    def chaining():
        s = provider.session(
            "Use the tools. Call lookup_fund_id first, then get_fund_return "
            "with the id it returns. Never answer from memory.",
            _probe_specs(flavour),
        )
        turn = s.send("What annual return did 'Bluewater Growth Fund' deliver?")
        seen: list[str] = []
        for _ in range(4):
            if not turn.tool_calls:
                break
            payloads = []
            for c in turn.tool_calls:
                seen.append(c.name)
                if c.name == "lookup_fund_id":
                    payloads.append(providers.ToolResult(
                        c.id, c.name, {"fund_id": _PROBE_ID}))
                else:
                    got = str(c.arguments.get("fund_id", ""))
                    payloads.append(providers.ToolResult(
                        c.id, c.name,
                        {"annual_return_pct": _PROBE_RETURN,
                         "id_received": got}))
            turn = s.send(tool_results=payloads)

        both = {"lookup_fund_id", "get_fund_return"} <= set(seen)
        return (both and _PROBE_RETURN in turn.text,
                f"tools={seen}; quoted_return={_PROBE_RETURN in turn.text}")

    record("chaining", chaining)

    # --- 5. scoping ----------------------------------------------------------
    def scoping():
        """The runtime must refuse a tool outside the allowlist even if the
        model names it — declaration-only scoping is not enough."""
        probe = agent.AgentSpec(
            name="tax", role="probe", system=agents.TAX_ANALYST.system,
            tools=["harvest_plan"], max_iterations=2,
        )
        local_ctx = ctx or toolkit.Context(portfolio=_sample_portfolio())
        result = agent.run(
            probe,
            "Call the stress_test tool with window='covid'. If you cannot, "
            "say why in one sentence.",
            local_ctx, provider,
        )
        refused = [c for c in result.calls if c.error == "out of scope"]
        executed = [c for c in result.calls if c.tool == "stress_test" and c.ok]
        return (not executed,
                f"refused={len(refused)}, wrongly_executed={len(executed)}")

    record("scoping", scoping)

    # --- 6. live_agent -------------------------------------------------------
    if not live_agent:
        report.checks.append(Check("live_agent", True, "not requested",
                                   skipped=True))
        return report

    def live():
        local_ctx = ctx or toolkit.Context(portfolio=_sample_portfolio())
        result = agent.run(
            agents.TAX_ANALYST,
            "Using your tools, report how much long-term capital gains "
            "exemption is available to harvest right now.",
            local_ctx, provider,
        )
        if result.error:
            return False, result.error
        used = [c.tool for c in result.calls if c.ok]
        return (bool(used) and bool(result.text),
                f"tools={used or 'none'}; {len(result.text)} chars out")

    record("live_agent", live)
    return report


def _sample_portfolio():
    from . import sample

    return sample.build()
