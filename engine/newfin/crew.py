"""Orchestration: plan → investigate → synthesise → verify.

    question
       │
       ▼
    planner            one cheap call; picks specialists and writes their tasks
       │
       ▼
    specialists        each with scoped tools, run sequentially
       │               (portfolio · funds · risk · tax · behaviour)
       ▼
    synthesiser        merges findings into one answer, no tools
       │
       ▼
    critic             audits the draft against the computed report
       │
       ▼
    answer             revised once if the critic finds concrete defects

Sequential rather than parallel on purpose. The free Gemini tier allows roughly
10 requests a minute and a specialist makes several; running five at once
guarantees a rate-limit failure part-way through, which is worse than being
slower. The provider's RateLimiter paces the calls.

The critic is what makes this more than fan-out. A well-written wrong answer is
the specific failure mode of multi-agent systems — each hop sounds more
authoritative than the last — so the final gate re-checks the draft against the
deterministic report rather than against another opinion.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field

from . import agent, agents, providers, toolkit

_FENCE_RE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.S)

#: Keyword routing, used when the planner is unavailable or returns nonsense.
_FALLBACK_ROUTES: tuple[tuple[tuple[str, ...], str], ...] = (
    (("tax", "ltcg", "stcg", "harvest", "exemption", "capital gain"), "tax"),
    (("sip", "missed", "timing", "regular plan", "direct plan", "behaviour",
      "behavior"), "behaviour"),
    (("risk", "crash", "drawdown", "fall", "stress", "concentrat", "sector",
      "overlap", "duplicate"), "risk"),
    (("add", "buy", "switch", "should i", "instead", "better", "compare",
      "vs", "versus", "or "), "funds"),
)


@dataclass
class CrewResult:
    question: str
    answer: str
    plan: list[dict] = field(default_factory=list)
    findings: list[agent.AgentResult] = field(default_factory=list)
    draft: str = ""
    critique: dict | None = None
    revised: bool = False
    errors: list[str] = field(default_factory=list)

    @property
    def all_calls(self) -> list[agent.ToolCallRecord]:
        return [c for f in self.findings for c in f.calls]

    @property
    def input_tokens(self) -> int:
        return sum(f.input_tokens for f in self.findings)

    @property
    def output_tokens(self) -> int:
        return sum(f.output_tokens for f in self.findings)

    @property
    def tools_used(self) -> list[str]:
        return sorted({c.tool for c in self.all_calls if c.ok})


def _parse_json(text: str) -> dict | None:
    """Extract a JSON object from a model response.

    Models wrap JSON in code fences despite instructions not to, and sometimes
    add a sentence before it. Try the whole string, then a fenced block, then
    the outermost braces.
    """
    for candidate in _json_candidates(text):
        try:
            parsed = json.loads(candidate)
        except (json.JSONDecodeError, TypeError):
            continue
        if isinstance(parsed, dict):
            return parsed
    return None


def _json_candidates(text: str):
    text = (text or "").strip()
    if not text:
        return
    yield text
    if m := _FENCE_RE.search(text):
        yield m.group(1)
    start, end = text.find("{"), text.rfind("}")
    if 0 <= start < end:
        yield text[start:end + 1]


def _fallback_plan(question: str) -> list[dict]:
    """Deterministic routing when the planner can't be used.

    Always includes `portfolio` — no question about a portfolio is answerable
    without knowing where it stands.
    """
    lowered = f" {question.lower()} "
    chosen = ["portfolio"]
    for needles, name in _FALLBACK_ROUTES:
        if name not in chosen and any(n in lowered for n in needles):
            chosen.append(name)
    return [
        {"name": name,
         "task": f"Investigate your speciality as it bears on this question: "
                 f"{question}"}
        for name in chosen
    ]


def plan(question: str, ctx: toolkit.Context, provider: providers.Provider,
         trace: agent.Trace | None = None) -> tuple[list[dict], str | None]:
    """Ask the planner which specialists to engage. Falls back to keywords."""
    result = agent.run(
        agents.PLANNER,
        f"Question from the investor:\n\n{question}",
        ctx, provider, trace,
    )
    parsed = _parse_json(result.text)
    chosen = (parsed or {}).get("specialists")

    valid = []
    if isinstance(chosen, list):
        for entry in chosen:
            if not isinstance(entry, dict):
                continue
            name = str(entry.get("name", "")).strip().lower()
            if name in agents.SPECIALISTS:
                valid.append({
                    "name": name,
                    "task": str(entry.get("task") or question).strip(),
                })

    if valid:
        # De-duplicate while preserving the planner's ordering.
        seen, unique = set(), []
        for entry in valid:
            if entry["name"] not in seen:
                seen.add(entry["name"])
                unique.append(entry)
        return unique, None

    reason = result.error or "planner returned no usable plan"
    return _fallback_plan(question), reason


def investigate(question: str, ctx: toolkit.Context,
                provider: providers.Provider,
                trace: agent.Trace | None = None,
                max_specialists: int = 4,
                verify: bool = True) -> CrewResult:
    """Run the full crew against a question."""
    out = CrewResult(question=question, answer="")

    def say(msg: str) -> None:
        if trace:
            trace(msg)

    steps, fallback_reason = plan(question, ctx, provider, trace)
    if fallback_reason:
        out.errors.append(f"planner: {fallback_reason} — used keyword routing")
        say(f"[planner] unavailable ({fallback_reason}); keyword routing")
    if len(steps) > max_specialists:
        dropped = [s["name"] for s in steps[max_specialists:]]
        say(f"[planner] capping at {max_specialists}; dropped {', '.join(dropped)}")
        out.errors.append(f"dropped specialists for budget: {', '.join(dropped)}")
        steps = steps[:max_specialists]
    out.plan = steps
    say(f"[planner] engaging: {', '.join(s['name'] for s in steps)}")

    for step in steps:
        spec = agents.SPECIALISTS[step["name"]]
        result = agent.run(spec, step["task"], ctx, provider, trace)
        out.findings.append(result)
        if result.error:
            out.errors.append(f"{spec.name}: {result.error}")

    usable = [f for f in out.findings if f.text and not f.error]
    if not usable:
        out.answer = (
            "The analysis could not be completed — no specialist produced "
            "findings. " + ("; ".join(out.errors) if out.errors else "")
        ).strip()
        return out

    # --- synthesis ---
    brief = "\n\n".join(
        f"<finding source=\"{f.agent}\" tools_used=\"{', '.join(f.tools_used)}\">\n"
        f"{f.text}\n</finding>"
        for f in usable
    )
    synth_task = (
        f"The investor asked:\n\n{question}\n\n"
        f"Specialist findings:\n\n{brief}\n\n"
        f"Write the final answer."
    )
    synth = agent.run(agents.SYNTHESISER, synth_task, ctx, provider, trace)
    out.findings.append(synth)
    out.draft = synth.text
    out.answer = synth.text

    if synth.error:
        out.errors.append(f"synthesis: {synth.error}")
        # Fall back to the specialists' own words rather than returning nothing.
        out.answer = "\n\n".join(f"{f.agent}: {f.text}" for f in usable)
        return out

    if not verify:
        return out

    # --- verification ---
    critic_task = (
        f"The investor asked:\n\n{question}\n\n"
        f"Specialist findings:\n\n{brief}\n\n"
        f"Draft answer to audit:\n\n{out.draft}"
    )
    critic = agent.run(agents.CRITIC, critic_task, ctx, provider, trace)
    out.findings.append(critic)
    verdict = _parse_json(critic.text) or {}
    problems = [p for p in (verdict.get("problems") or []) if str(p).strip()]
    out.critique = {
        "verdict": verdict.get("verdict", "unknown"),
        "problems": problems,
        "note": verdict.get("note", ""),
    }

    if verdict.get("verdict") == "revise" and problems:
        say(f"[critic] {len(problems)} problem(s) — revising")
        revision = agent.run(
            agents.SYNTHESISER,
            synth_task + "\n\nA reviewer found these factual problems with your "
            "draft. Fix them and rewrite the answer. Do not introduce any new "
            "numbers:\n- " + "\n- ".join(str(p) for p in problems),
            ctx, provider, trace,
        )
        out.findings.append(revision)
        if revision.text and not revision.error:
            out.answer = revision.text
            out.revised = True
    elif problems:
        # Critic listed problems but didn't ask for a revision — surface them
        # rather than dropping them silently.
        say(f"[critic] passed with {len(problems)} note(s)")

    return out
