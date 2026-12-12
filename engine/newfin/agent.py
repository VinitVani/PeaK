"""The agent runtime: a bounded tool-calling loop.

One agent = a system prompt + a scoped subset of tools + a budget. The loop is
deliberately small and boring; the interesting behaviour lives in the tools and
the agent definitions.

Three properties matter more than cleverness here:

**Scoped tools.** An agent only sees the tools its role needs. A tax specialist
handed the whole toolkit wanders; handed four tools it does tax work. If it asks
for something outside its scope, it gets told so and can adapt.

**Bounded.** Every agent has a hard iteration cap. A loop that can run forever
will, usually at 2am against a rate-limited free tier.

**Traced.** Every tool call is recorded with its arguments. When an agent
reaches a wrong conclusion you need to see which facts it actually fetched, not
guess from the prose.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable

from . import providers, toolkit


@dataclass
class AgentSpec:
    name: str
    #: One line the planner uses to decide whether this agent is needed.
    role: str
    system: str
    #: Tool names this agent may call. Empty means no tools (synthesis only).
    tools: list[str] = field(default_factory=list)
    max_iterations: int = 6
    #: Report sections this agent needs from get_portfolio. None means all of
    #: it. Trimming keeps requests inside per-minute token limits and stops a
    #: specialist wandering into another's territory.
    report_sections: tuple[str, ...] | None = None


@dataclass
class ToolCallRecord:
    agent: str
    tool: str
    arguments: dict
    ok: bool
    error: str | None = None


@dataclass
class AgentResult:
    agent: str
    text: str
    calls: list[ToolCallRecord] = field(default_factory=list)
    iterations: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    stopped: str = "completed"
    error: str | None = None

    @property
    def tools_used(self) -> list[str]:
        return sorted({c.tool for c in self.calls})


#: Called with human-readable progress lines.
Trace = Callable[[str], None]


#: Provider name -> tool-schema flavour.
_FLAVOUR = {"gemini": "gemini", "claude": "anthropic", "groq": "openai"}


def _specs_for(spec: AgentSpec, flavour: str) -> list[dict]:
    """Tool declarations limited to this agent's allowlist.

    Names are read via `toolkit.spec_name` because the OpenAI shape nests the
    name under `function`, so a plain `s["name"]` lookup would silently match
    nothing and hand the agent zero tools.
    """
    if not spec.tools:
        return []
    allowed = set(spec.tools)
    return [s for s in toolkit.specs(flavour)
            if toolkit.spec_name(s) in allowed]


def run(spec: AgentSpec, task: str, ctx: toolkit.Context,
        provider: providers.Provider, trace: Trace | None = None) -> AgentResult:
    """Run one agent to completion or to its iteration cap."""
    tool_specs = _specs_for(spec, _FLAVOUR.get(provider.name, "anthropic"))
    if spec.report_sections is not None:
        ctx = ctx.scoped(spec.report_sections)
    result = AgentResult(agent=spec.name, text="")

    def say(msg: str) -> None:
        if trace:
            trace(msg)

    # Surface rate-limit pauses; a silent 60s wait looks like a hang.
    if hasattr(provider, "trace"):
        provider.trace = lambda m: say(f"[{spec.name}] {m}")

    try:
        session = provider.session(spec.system, tool_specs or None)
    except providers.ProviderError as exc:
        result.error = str(exc)
        result.stopped = "provider_error"
        return result

    say(f"[{spec.name}] starting ({len(tool_specs)} tools)")

    try:
        turn = session.send(task)
    except providers.ProviderError as exc:
        result.error = str(exc)
        result.stopped = "provider_error"
        return result

    while True:
        result.iterations += 1
        result.input_tokens += turn.input_tokens or 0
        result.output_tokens += turn.output_tokens or 0

        if not turn.wants_tools:
            result.text = turn.text.strip()
            break

        if result.iterations >= spec.max_iterations:
            # Ask for a conclusion with what it already has rather than
            # returning an empty result.
            result.stopped = "iteration_cap"
            say(f"[{spec.name}] hit iteration cap — requesting a summary")
            try:
                final = session.send(
                    "You have reached your tool-call budget. Summarise your "
                    "findings now using only what you have already gathered, "
                    "and state explicitly what you could not check."
                )
                result.text = final.text.strip()
                result.input_tokens += final.input_tokens or 0
                result.output_tokens += final.output_tokens or 0
            except providers.ProviderError as exc:
                result.error = str(exc)
            break

        tool_results = []
        for call in turn.tool_calls:
            if spec.tools and call.name not in set(spec.tools):
                # Out of scope: tell the model rather than silently executing.
                payload = {
                    "error": f"{call.name} is not available to you",
                    "your_tools": spec.tools,
                }
                result.calls.append(ToolCallRecord(
                    spec.name, call.name, call.arguments, ok=False,
                    error="out of scope",
                ))
                say(f"[{spec.name}] refused out-of-scope tool {call.name}")
            else:
                say(f"[{spec.name}] → {call.name}({_brief(call.arguments)})")
                payload = toolkit.call(ctx, call.name, call.arguments)
                failed = isinstance(payload, dict) and "error" in payload
                result.calls.append(ToolCallRecord(
                    spec.name, call.name, call.arguments, ok=not failed,
                    error=payload.get("error") if failed else None,
                ))
                if failed:
                    say(f"[{spec.name}]   ! {payload['error'][:80]}")

            tool_results.append(providers.ToolResult(
                id=call.id, name=call.name, content=payload
            ))

        try:
            turn = session.send(tool_results=tool_results)
        except providers.ProviderError as exc:
            result.error = str(exc)
            result.stopped = "provider_error"
            break

    say(f"[{spec.name}] done — {len(result.calls)} tool call(s), "
        f"{result.output_tokens} output tokens")
    return result


def _brief(arguments: dict, limit: int = 60) -> str:
    if not arguments:
        return ""
    text = ", ".join(f"{k}={v!r}" for k, v in arguments.items())
    return text if len(text) <= limit else text[: limit - 1] + "…"
