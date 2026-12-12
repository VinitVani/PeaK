"""LLM provider backends.

The advisor layer is deliberately provider-agnostic. `analytics` computes every
number; the model only explains them — so which model does the explaining is a
swappable detail, not an architectural commitment.

Three backends:

  claude  Anthropic Claude, with server-side refusal fallback
  gemini  Google Gemini via the google-genai SDK
  groq    Groq's OpenAI-compatible endpoint (most generous free tier)

Selection order: NEWFIN_PROVIDER if set, else whichever API key is present
(claude, then gemini, then groq).

Each provider paces itself against whichever limit actually binds it: Gemini's
free tier caps requests per day, Groq's caps tokens per minute. Those need
different mechanisms, so both RateLimiter and TokenBucket exist.
"""

from __future__ import annotations

import json
import re

import requests
from dataclasses import dataclass
from typing import Any, Callable, Protocol

from . import config

#: Called with each chunk of streamed text.
Sink = Callable[[str], None]


@dataclass
class Result:
    text: str
    provider: str
    model: str
    input_tokens: int | None = None
    output_tokens: int | None = None


@dataclass
class ToolCall:
    """A tool invocation requested by the model."""
    id: str
    name: str
    arguments: dict


@dataclass
class ToolResult:
    id: str
    name: str
    content: dict


@dataclass
class Turn:
    """One model response inside a conversation."""
    text: str
    tool_calls: list[ToolCall]
    input_tokens: int | None = None
    output_tokens: int | None = None

    @property
    def wants_tools(self) -> bool:
        return bool(self.tool_calls)


class ProviderError(RuntimeError):
    pass


class MalformedToolCall(ProviderError):
    """The model emitted a tool call the provider could not parse.

    Recoverable: the model can be asked to reissue it. Distinguished from
    ProviderError so the agent loop keeps going instead of losing the
    specialist entirely.
    """


class Session(Protocol):
    """A multi-turn conversation that can call tools.

    Each provider keeps history in its own native format — converting back and
    forth loses thinking blocks, tool-call ids and signatures, which both APIs
    require echoed verbatim.
    """

    def send(self, text: str | None = None,
             tool_results: list[ToolResult] | None = None) -> Turn:
        ...


class Provider(Protocol):
    name: str
    model: str

    def generate(self, system: str, prompt: str, sink: Sink | None = None) -> Result:
        ...

    def session(self, system: str, tools: list[dict] | None = None) -> Session:
        ...


# --- pacing ------------------------------------------------------------------


class RateLimiter:
    """Minimum spacing between requests.

    A multi-agent run makes many calls in quick succession, and Gemini's free
    tier allows roughly 10 requests per minute. Without pacing an agent crew
    trips the limit part-way through and the run dies with half its findings.
    Spacing is cheaper than retry storms.
    """

    def __init__(self, min_interval_s: float = 0.0):
        self.min_interval_s = min_interval_s
        self._last = 0.0

    def wait(self) -> None:
        if self.min_interval_s <= 0:
            return
        import time

        elapsed = time.monotonic() - self._last
        if elapsed < self.min_interval_s:
            time.sleep(self.min_interval_s - elapsed)
        self._last = time.monotonic()


class TokenBucket:
    """Rolling-window tokens-per-minute limiter.

    Request spacing is not enough for every provider. Groq's free tier allows
    1,000 requests a day but only ~12,000 tokens a *minute*, and one crew run
    spends ~26,000 — so the binding constraint is tokens, not calls. This
    tracks spend over a trailing 60 seconds and waits until the next request
    fits, which turns a mid-run 429 into a pause.
    """

    def __init__(self, tokens_per_minute: int = 0, window_s: float = 60.0):
        self.tokens_per_minute = tokens_per_minute
        self.window_s = window_s
        self._spend: list[tuple[float, int]] = []   # (monotonic ts, tokens)

    def _prune(self, now: float) -> None:
        cutoff = now - self.window_s
        self._spend = [(t, n) for t, n in self._spend if t > cutoff]

    def used(self) -> int:
        import time

        self._prune(time.monotonic())
        return sum(n for _, n in self._spend)

    def reserve(self, estimated: int,
                trace: Callable[[str], None] | None = None) -> None:
        """Block until `estimated` tokens fit inside the window."""
        if self.tokens_per_minute <= 0:
            return
        import time

        while True:
            now = time.monotonic()
            self._prune(now)
            used = sum(n for _, n in self._spend)
            if used + estimated <= self.tokens_per_minute or not self._spend:
                return
            # Wait until the oldest entry ages out of the window.
            sleep_for = max(0.5, self._spend[0][0] + self.window_s - now + 0.25)
            if trace:
                trace(f"token budget {used:,}/{self.tokens_per_minute:,} per min — "
                      f"pausing {sleep_for:.0f}s")
            time.sleep(sleep_for)

    def record(self, tokens: int) -> None:
        import time

        if self.tokens_per_minute > 0 and tokens > 0:
            self._spend.append((time.monotonic(), tokens))


def estimate_tokens(text: str) -> int:
    """Rough token count. Four characters per token is close enough for
    deciding whether to wait; actual usage is recorded after the response."""
    return max(1, len(text) // 4)


# Gemini puts a RetryInfo hint in the error body; Groq phrases it in prose.
_RETRY_DELAY_RES = (
    re.compile(r"'retryDelay': '(\d+(?:\.\d+)?)s'"),
    re.compile(r"try again in (\d+(?:\.\d+)?)\s*s", re.I),
    re.compile(r"retry-after[\"'\s:]+(\d+(?:\.\d+)?)", re.I),
)


def _suggested_retry_delay(message: str) -> float | None:
    """Pull the server's own retry hint out of a 429 body.

    Gemini returns `retryDelay` in a RetryInfo detail; Groq writes "try again
    in 20.5s" in prose. Honouring the server's own number beats guessing a
    backoff, and distinguishes a per-minute limit (retry in ~10s, worth waiting
    for) from a per-day one (retry in minutes, not worth it).
    """
    for pattern in _RETRY_DELAY_RES:
        if m := pattern.search(message):
            return float(m.group(1))
    return None


def _is_rate_limited(message: str) -> bool:
    return "429" in message or "RESOURCE_EXHAUSTED" in message


#: Wait out anything up to this. A tokens-per-minute window is 60s, so a hint
#: of 40-70s is a recoverable throttle worth sleeping through. Beyond ~90s the
#: hint indicates a daily quota, where sleeping only delays the same failure.
DEFAULT_MAX_RETRY_WAIT_S = 90.0


def with_retry(fn, attempts: int = 3,
               max_wait_s: float = DEFAULT_MAX_RETRY_WAIT_S,
               trace: Callable[[str], None] | None = None):
    """Call `fn`, retrying rate-limit errors using the server's hint.

    The threshold separates the two kinds of limit these providers impose. A
    per-minute token cap resets inside the window, so waiting works. A daily
    request quota does not, and sleeping just defers the same failure — better
    to surface that so the caller can switch provider or stop.
    """
    import time

    for attempt in range(attempts):
        try:
            return fn()
        except ProviderError as exc:
            text = str(exc)
            if not _is_rate_limited(text) or attempt == attempts - 1:
                raise
            delay = _suggested_retry_delay(text)
            if delay is None or delay > max_wait_s:
                raise ProviderError(
                    f"Rate limit exceeded and the suggested wait "
                    f"({delay if delay is not None else 'unknown'}s) is too "
                    f"long to retry — a daily quota is likely exhausted. "
                    f"Try another provider (-p groq / -p gemini) or another "
                    f"model via NEWFIN_<PROVIDER>_AGENT_MODEL. "
                    f"Original: {text[:200]}"
                ) from exc
            if trace:
                trace(f"rate limited; retrying in {delay:.0f}s")
            time.sleep(delay + 0.5)
    raise ProviderError("retry loop exhausted")  # pragma: no cover


# --- Claude ------------------------------------------------------------------


class ClaudeSession:
    """Tool-calling conversation on the Claude Messages API.

    The assistant's `content` is appended verbatim rather than reconstructed:
    with adaptive thinking the response carries thinking blocks that must be
    echoed back unchanged, and tool_use ids have to match their tool_result.

    Not exercised against the live API — no Anthropic key was available while
    this was written. The shape follows the documented contract; treat the
    first real run as a first run.
    """

    def __init__(self, client, model: str, system: str,
                 tools: list[dict] | None, limiter: RateLimiter):
        self._client = client
        self.model = model
        self._limiter = limiter
        self._tools = list(tools or [])
        self._system = system
        self._messages: list[dict] = []

    def send(self, text: str | None = None,
             tool_results: list[ToolResult] | None = None) -> Turn:
        if text is not None:
            self._messages.append({"role": "user", "content": text})
        if tool_results:
            # All results for one assistant turn go in a single user message;
            # splitting them trains the model out of parallel tool use.
            self._messages.append({"role": "user", "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": r.id,
                    "content": json.dumps(r.content, default=str,
                                          ensure_ascii=False),
                }
                for r in tool_results
            ]})

        self._limiter.wait()
        kwargs: dict = {
            "model": self.model,
            "max_tokens": 16_000,
            "system": [{"type": "text", "text": self._system,
                        "cache_control": {"type": "ephemeral"}}],
            "messages": self._messages,
            "thinking": {"type": "adaptive"},
            "betas": ["server-side-fallback-2026-07-01"],
            "fallbacks": "default",
        }
        if self._tools:
            kwargs["tools"] = self._tools

        try:
            resp = self._client.beta.messages.create(**kwargs)
        except Exception as exc:
            raise ProviderError(f"Claude request failed: {exc}") from exc

        if resp.stop_reason == "refusal":
            category = getattr(resp.stop_details, "category", None)
            raise ProviderError(
                f"Claude declined this request (category: {category})."
            )

        # Verbatim echo — preserves thinking blocks and tool_use signatures.
        self._messages.append({"role": "assistant", "content": resp.content})

        text_out, calls = [], []
        for block in resp.content:
            if block.type == "text":
                text_out.append(block.text)
            elif block.type == "tool_use":
                calls.append(ToolCall(id=block.id, name=block.name,
                                      arguments=dict(block.input or {})))

        return Turn(
            text="".join(text_out),
            tool_calls=calls,
            input_tokens=resp.usage.input_tokens,
            output_tokens=resp.usage.output_tokens,
        )


class ClaudeProvider:
    name = "claude"
    #: Paid tier; no artificial spacing needed.
    default_min_interval_s = 0.0

    def __init__(self, model: str | None = None,
                 min_interval_s: float | None = None):
        self.model = model or config.claude_model()
        self.limiter = RateLimiter(
            self.default_min_interval_s if min_interval_s is None else min_interval_s
        )

    def session(self, system: str, tools: list[dict] | None = None) -> Session:
        import anthropic

        key = config.anthropic_key()
        if not key:
            raise ProviderError("ANTHROPIC_API_KEY not set.")
        return ClaudeSession(
            anthropic.Anthropic(api_key=key), self.model, system,
            tools, self.limiter,
        )

    def generate(self, system: str, prompt: str, sink: Sink | None = None) -> Result:
        try:
            import anthropic
        except ImportError as exc:
            raise ProviderError(
                "anthropic SDK not installed. Run: pip install -r requirements.txt"
            ) from exc

        key = config.anthropic_key()
        if not key:
            raise ProviderError("ANTHROPIC_API_KEY not set.")

        client = anthropic.Anthropic(api_key=key)
        chunks: list[str] = []
        with client.beta.messages.stream(
            model=self.model,
            max_tokens=16_000,
            # If safety classifiers decline, the API retries on another model
            # within the same call rather than returning nothing.
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            thinking={"type": "adaptive"},
            output_config={"effort": "high"},
            system=[
                {
                    "type": "text",
                    "text": system,
                    # Stable prefix — cached, so repeat runs only pay for the
                    # changing report.
                    "cache_control": {"type": "ephemeral"},
                }
            ],
            messages=[{"role": "user", "content": prompt}],
        ) as stream:
            for text in stream.text_stream:
                chunks.append(text)
                if sink:
                    sink(text)
            final = stream.get_final_message()

        if final.stop_reason == "refusal":
            category = getattr(final.stop_details, "category", None)
            raise ProviderError(
                f"Claude declined this request (category: {category}); the "
                f"fallback model also declined."
            )

        return Result(
            text="".join(chunks),
            provider=self.name,
            model=final.model,
            input_tokens=final.usage.input_tokens,
            output_tokens=final.usage.output_tokens,
        )


# --- Gemini ------------------------------------------------------------------


class GeminiSession:
    """Tool-calling conversation on the Gemini API.

    History is kept as native `types.Content`. The model's own turn must be
    appended verbatim before the tool response, or the API rejects the
    follow-up as an orphaned function call.
    """

    def __init__(self, client, model: str, system: str,
                 tools: list[dict] | None, limiter: RateLimiter):
        from google.genai import types

        self._types = types
        self._client = client
        self.model = model
        self._limiter = limiter
        self._history: list[Any] = []
        self._config = types.GenerateContentConfig(
            system_instruction=system,
            max_output_tokens=16_000,
            tools=(
                [types.Tool(function_declarations=list(tools))] if tools else None
            ),
        )

    def send(self, text: str | None = None,
             tool_results: list[ToolResult] | None = None) -> Turn:
        types = self._types

        if text is not None:
            self._history.append(
                types.Content(role="user", parts=[types.Part(text=text)])
            )
        if tool_results:
            self._history.append(types.Content(role="user", parts=[
                types.Part.from_function_response(
                    name=r.name, response=r.content
                )
                for r in tool_results
            ]))

        def attempt():
            self._limiter.wait()
            try:
                return self._client.models.generate_content(
                    model=self.model, contents=self._history, config=self._config
                )
            except Exception as exc:
                raise ProviderError(f"Gemini request failed: {exc}") from exc

        # Short per-minute limits are worth waiting out; a daily quota is not,
        # and with_retry tells them apart from the server's own hint.
        resp = with_retry(attempt)

        candidate = (resp.candidates or [None])[0]
        if candidate is None:
            raise ProviderError("Gemini returned no candidates")
        # Echo the model's turn back into history before any tool response.
        if candidate.content is not None:
            self._history.append(candidate.content)

        calls = [
            ToolCall(id=fc.id or f"{fc.name}-{i}", name=fc.name,
                     arguments=dict(fc.args or {}))
            for i, fc in enumerate(resp.function_calls or [])
        ]
        usage = getattr(resp, "usage_metadata", None)
        return Turn(
            text=resp.text or "",
            tool_calls=calls,
            input_tokens=getattr(usage, "prompt_token_count", None),
            output_tokens=getattr(usage, "candidates_token_count", None),
        )


class GeminiProvider:
    name = "gemini"
    #: Free tier allows ~10 requests/minute; space calls to stay under it.
    default_min_interval_s = 6.5

    def __init__(self, model: str | None = None,
                 min_interval_s: float | None = None):
        self.model = model or config.gemini_model()
        self.limiter = RateLimiter(
            self.default_min_interval_s if min_interval_s is None else min_interval_s
        )

    def session(self, system: str, tools: list[dict] | None = None) -> Session:
        from google import genai

        key = config.gemini_key()
        if not key:
            raise ProviderError("GEMINI_API_KEY not set.")
        return GeminiSession(
            genai.Client(api_key=key), self.model, system,
            tools, self.limiter,
        )

    def generate(self, system: str, prompt: str, sink: Sink | None = None) -> Result:
        try:
            from google import genai
            from google.genai import types
        except ImportError as exc:
            raise ProviderError(
                "google-genai not installed. Run: pip install google-genai"
            ) from exc

        key = config.gemini_key()
        if not key:
            raise ProviderError("GEMINI_API_KEY not set.")

        client = genai.Client(api_key=key)
        cfg = types.GenerateContentConfig(
            system_instruction=system,
            # Gemini 3 models reason by default; a generous ceiling keeps the
            # answer from being truncated by thinking tokens.
            max_output_tokens=16_000,
        )

        chunks: list[str] = []
        usage = None
        try:
            for event in client.models.generate_content_stream(
                model=self.model, contents=prompt, config=cfg
            ):
                if event.text:
                    chunks.append(event.text)
                    if sink:
                        sink(event.text)
                if getattr(event, "usage_metadata", None):
                    usage = event.usage_metadata
        except Exception as exc:
            raise ProviderError(f"Gemini request failed: {exc}") from exc

        if not chunks:
            raise ProviderError(
                "Gemini returned no text. This usually means the response was "
                "blocked by a safety filter or the token budget was consumed "
                "entirely by reasoning."
            )

        return Result(
            text="".join(chunks),
            provider=self.name,
            model=self.model,
            input_tokens=getattr(usage, "prompt_token_count", None),
            output_tokens=getattr(usage, "candidates_token_count", None),
        )


# --- Groq --------------------------------------------------------------------


#: Reasoning models on Groq (qwen3.6, some others) emit their chain of thought
#: inline in `content` wrapped in <think> tags, rather than in the separate
#: `reasoning` field. Left in place it leaks into the user-facing answer and
#: breaks JSON parsing for the planner and critic, whose replies must be a bare
#: object. An unterminated opener is handled too — a truncated response can
#: leave <think> with no closing tag.
_THINK_BLOCK_RE = re.compile(r"<think>.*?</think>", re.S | re.I)
_THINK_OPEN_RE = re.compile(r"<think>.*\Z", re.S | re.I)


def strip_reasoning(text: str) -> str:
    """Remove inline <think> reasoning from a model response."""
    if not text or "<think>" not in text.lower():
        return text
    cleaned = _THINK_BLOCK_RE.sub("", text)
    cleaned = _THINK_OPEN_RE.sub("", cleaned)
    return cleaned.strip()


class GroqSession:
    """Tool-calling conversation on Groq's OpenAI-compatible endpoint.

    Two shape differences from the other backends worth noting:

    * tool declarations nest under `function`, and `tool_calls[].function
      .arguments` arrives as a JSON *string* that has to be parsed — a model
      occasionally emits malformed JSON there, which must not kill the run.
    * each tool result is its own `{"role": "tool"}` message keyed by
      `tool_call_id`, unlike Anthropic's single user turn carrying every result.
    """

    ENDPOINT = "https://api.groq.com/openai/v1/chat/completions"

    def __init__(self, api_key: str, model: str, system: str,
                 tools: list[dict] | None, limiter: RateLimiter,
                 bucket: TokenBucket, max_tokens: int = 8_000,
                 trace: Callable[[str], None] | None = None):
        self._trace = trace
        self._key = api_key
        self.model = model
        self._limiter = limiter
        self._bucket = bucket
        self._tools = list(tools or [])
        self._max_tokens = max_tokens
        self._messages: list[dict] = [{"role": "system", "content": system}]

    def send(self, text: str | None = None,
             tool_results: list[ToolResult] | None = None) -> Turn:
        if text is not None:
            self._messages.append({"role": "user", "content": text})
        for r in (tool_results or []):
            self._messages.append({
                "role": "tool",
                "tool_call_id": r.id,
                "name": r.name,
                "content": json.dumps(r.content, default=str, ensure_ascii=False),
            })

        payload: dict = {
            "model": self.model,
            "max_tokens": self._max_tokens,
            "messages": self._messages,
        }
        if self._tools:
            payload["tools"] = self._tools

        body = json.dumps(payload, ensure_ascii=False)
        # Reserve prompt + the full output ceiling. Groq counts `max_tokens`
        # toward the per-minute budget in advance, so reserving a fraction of
        # it (an earlier bug divided by 4) understates the request and lets
        # through calls the server then rejects for size.
        self._bucket.reserve(estimate_tokens(body) + self._max_tokens,
                             trace=self._trace)

        def attempt():
            self._limiter.wait()
            try:
                resp = requests.post(
                    self.ENDPOINT,
                    headers={"Authorization": f"Bearer {self._key}",
                             "Content-Type": "application/json"},
                    data=body.encode("utf-8"),
                    timeout=180,
                )
            except Exception as exc:
                raise ProviderError(f"Groq request failed: {exc}") from exc

            if resp.status_code == 429:
                raise ProviderError(f"Groq rate limited (429): {resp.text[:300]}")
            if resp.status_code == 400 and "tool_use_failed" in resp.text:
                # Llama models sometimes emit a malformed function call, which
                # Groq rejects outright rather than passing through. That's the
                # model's mistake to recover from, not a reason to lose the
                # agent — surface it as a tool error it can see and retry.
                raise MalformedToolCall(resp.text[:400])
            if resp.status_code >= 400:
                raise ProviderError(
                    f"Groq error {resp.status_code}: {resp.text[:300]}"
                )
            try:
                return resp.json()
            except ValueError as exc:
                raise ProviderError(
                    f"Groq returned non-JSON: {resp.text[:200]}"
                ) from exc

        try:
            data = with_retry(attempt)
        except MalformedToolCall as exc:
            # Drop the failed turn from history and report it back as a normal
            # assistant message, so the next send() gives the model a clean
            # chance to reissue the call properly.
            self._messages.append({
                "role": "assistant",
                "content": "(my previous tool call was malformed)",
            })
            return Turn(
                text=(
                    "A tool call could not be parsed by the provider. Reissue it "
                    "as a single well-formed function call with valid JSON "
                    f"arguments. Detail: {exc}"
                ),
                tool_calls=[],
            )

        usage = data.get("usage") or {}
        self._bucket.record(int(usage.get("total_tokens") or 0))

        choices = data.get("choices") or []
        if not choices:
            raise ProviderError(f"Groq returned no choices: {str(data)[:200]}")
        message = choices[0].get("message") or {}

        raw_content = message.get("content") or ""
        content = strip_reasoning(raw_content)
        finish = choices[0].get("finish_reason")

        if not content and raw_content:
            # Everything was reasoning. On a reasoning model whose chain of
            # thought is inline in `content`, hitting the output cap truncates
            # mid-<think>, so stripping leaves nothing — which previously
            # surfaced as a silently blank answer. Say so instead.
            note = (
                "The model spent its entire output budget on reasoning and "
                "produced no answer"
                + (" (response was truncated at the token limit)."
                   if finish == "length" else ".")
            )
            content = f"[{note}]"

        # Echo the assistant turn so tool_call ids stay matched. Reasoning is
        # stripped from the stored copy too, to keep it out of later prompts.
        self._messages.append({
            "role": "assistant",
            "content": content,
            **({"tool_calls": message["tool_calls"]}
               if message.get("tool_calls") else {}),
        })

        calls = []
        for i, tc in enumerate(message.get("tool_calls") or []):
            fn = tc.get("function") or {}
            raw = fn.get("arguments") or "{}"
            try:
                arguments = json.loads(raw) if isinstance(raw, str) else dict(raw)
            except ValueError:
                # Malformed arguments are the model's error to recover from,
                # not a reason to abort the run.
                arguments = {"__malformed_arguments__": str(raw)[:200]}
            calls.append(ToolCall(
                id=tc.get("id") or f"{fn.get('name')}-{i}",
                name=fn.get("name") or "",
                arguments=arguments if isinstance(arguments, dict) else {},
            ))

        if finish == "length" and not calls:
            content = (content + "\n\n[Truncated at the output token limit — "
                       "this answer may be incomplete.]").strip()

        return Turn(
            text=content,
            tool_calls=calls,
            input_tokens=usage.get("prompt_tokens"),
            output_tokens=usage.get("completion_tokens"),
        )


#: Per-model free-tier tokens-per-minute, read from x-ratelimit-limit-tokens.
#: Groq counts `max_tokens` toward this budget *before* running the request, so
#: an output ceiling equal to the whole TPM allowance is rejected with a 413
#: even for a two-word prompt. Output budget is therefore derived from TPM.
GROQ_TPM = {
    "llama-3.3-70b-versatile": 12_000,
    "openai/gpt-oss-120b": 8_000,
    "openai/gpt-oss-20b": 8_000,
    "qwen/qwen3.6-27b": 8_000,
    "llama-3.1-8b-instant": 6_000,
}
GROQ_DEFAULT_TPM = 8_000


class GroqProvider:
    name = "groq"
    #: Free tier allows 1,000 requests/day but only 6-12k tokens/minute, so
    #: tokens are the real constraint and requests need no spacing.
    default_min_interval_s = 0.0

    def __init__(self, model: str | None = None,
                 min_interval_s: float | None = None,
                 tokens_per_minute: int | None = None):
        self.model = model or config.groq_model()
        tpm = (tokens_per_minute
               if tokens_per_minute is not None
               else GROQ_TPM.get(self.model, GROQ_DEFAULT_TPM))
        self.tokens_per_minute = tpm
        self.limiter = RateLimiter(
            self.default_min_interval_s if min_interval_s is None else min_interval_s
        )
        # Leave headroom so pacing kicks in before the server rejects.
        self.bucket = TokenBucket(int(tpm * 0.9))
        # Output ceiling must leave room for the prompt inside one TPM window.
        self.max_output_tokens = max(1_024, int(tpm * 0.25))
        #: Set by callers that want pacing messages surfaced.
        self.trace: Callable[[str], None] | None = None

    def session(self, system: str, tools: list[dict] | None = None) -> Session:
        key = config.groq_key()
        if not key:
            raise ProviderError("GROQ_API_KEY not set.")
        return GroqSession(key, self.model, system, tools,
                           self.limiter, self.bucket,
                           max_tokens=self.max_output_tokens,
                           trace=self.trace)

    def generate(self, system: str, prompt: str, sink: Sink | None = None) -> Result:
        """Single-shot completion, for the non-agent `advise` path."""
        session = self.session(system, None)
        turn = session.send(prompt)
        if sink and turn.text:
            sink(turn.text)
        return Result(
            text=turn.text, provider=self.name, model=self.model,
            input_tokens=turn.input_tokens, output_tokens=turn.output_tokens,
        )


# --- selection ---------------------------------------------------------------

_REGISTRY: dict[str, type] = {
    "claude": ClaudeProvider,
    "gemini": GeminiProvider,
    "groq": GroqProvider,
}


def available() -> list[str]:
    """Providers with a usable API key present."""
    out = []
    if config.anthropic_key():
        out.append("claude")
    if config.gemini_key():
        out.append("gemini")
    if config.groq_key():
        out.append("groq")
    return out


def resolve(name: str | None = None) -> Provider:
    """Pick a provider.

    Explicit `name` wins, then NEWFIN_PROVIDER, then whichever key is present.
    Raising with the list of options beats defaulting to a provider the user
    has no key for and failing deeper in the call.
    """
    choice = (name or config.provider() or "").strip().lower()

    if not choice:
        found = available()
        if not found:
            raise ProviderError(
                "No LLM API key found. Set ANTHROPIC_API_KEY, GEMINI_API_KEY "
                "or GROQ_API_KEY in .env (copy .env.example)."
            )
        choice = found[0]

    if choice not in _REGISTRY:
        raise ProviderError(
            f"Unknown provider {choice!r}. Options: {', '.join(_REGISTRY)}"
        )
    return _REGISTRY[choice]()


def resolve_for_agents(name: str | None = None) -> Provider:
    """Provider configured for multi-agent runs.

    A crew makes roughly fifteen calls per question, so it needs a model with
    daily headroom rather than the highest-quality one. On Gemini's free tier
    the newest Flash allows only ~20 requests/day — enough for single-shot
    `advise`, exhausted by one crew run — so agents use a model with a larger
    separate allowance.
    """
    base = resolve(name)
    override = config.agent_model(base.name)
    if not override or override == base.model:
        return base
    return _REGISTRY[base.name](model=override)
