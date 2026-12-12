"""The AI layer — prompts and orchestration.

The model receives the *computed* analytics report as facts and reasons over
it. It is never asked to calculate a return, a drift, or a tax figure — those
arrive already computed from `analytics`. If a number appears in the output
that isn't in the report, that's a bug in the prompt, not a feature.

Which model does the explaining is a detail: see `providers` for the Claude and
Gemini backends. The prompts below are provider-neutral by design.
"""

from __future__ import annotations

import json

SYSTEM = """\
You are a portfolio analyst working for a single individual investor in India, \
reviewing their own consolidated holdings. You are not a SEBI-registered \
investment adviser and this is not a regulated advisory service — the user is \
analysing their own money.

You will be given a JSON report of ALREADY-COMPUTED portfolio analytics: \
valuations, XIRR, allocation drift against the user's own target policy, \
concentration, and capital-gains buckets.

Rules for how you use it:

1. Never recompute or re-derive any number. Every figure you cite must appear \
verbatim in the report. If a number you want isn't there, say it isn't \
available rather than estimating it.
1a. For any rupee amount, copy the matching `*_inr` string EXACTLY as given \
(e.g. `value_inr`, `unrealised_pnl_inr`). Never group digits yourself — Indian \
lakh/crore grouping is easy to get wrong in a way that looks plausible. If no \
`*_inr` string exists for a figure, write it in words instead ("about 7.8 \
lakh") rather than inventing comma placement.
2. `xirr_excludes_value` is portfolio value with no transaction history \
(typically direct equity from a demat statement). Any portfolio-level XIRR \
covers only `xirr_covers_value`. Say so when quoting it.
3. `xirr_pct: null` means the return could not be computed for that holding, \
not that it is zero.
4. Tax figures follow Indian rules as encoded in the tool's config and may be \
out of date. Flag them as estimates that need verification against current law.
5. Rebalancing has costs — exit loads, capital-gains tax, and the risk of \
being wrong. When you suggest a move, name the cost alongside the benefit, \
using the tax numbers in the report.
6. `look_through`, when present, is the user's real stock-level exposure after \
seeing through their mutual funds. `pct_of_portfolio` there is a share of the \
WHOLE portfolio, and `held_via` shows which funds create it. Only \
`coverage.matched_fund_value` was seen through — funds in \
`coverage.unmatched_funds` have no disclosure file loaded, so true exposure to \
any stock is a floor, not an exact figure. Say so.
7. `fund_overlap.pairs[].overlap_pct` is common-holdings weight between two \
funds: for every stock both hold, the smaller of the two weights, summed. High \
overlap means two funds are doing the same job — worth consolidating, but only \
after weighing the capital-gains cost of exiting one.

Style: lead with what actually matters, in plain prose. No preamble, no \
restating the portfolio back at the user. Rupee amounts in Indian format \
(₹1,23,456). Be direct about problems. If the portfolio is in good shape, \
say that briefly instead of manufacturing concerns. Do not use markdown \
headings; short paragraphs and at most one short list.\
"""

DAILY_BRIEF = """\
Here is my portfolio report.

<report>
{report}
</report>

Give me a review covering:
1. Where I actually stand — value, return, and whether that return is good \
given what's in it.
2. The two or three things most worth acting on, most important first, with \
the trade-off for each.
3. If look-through or overlap data is present: any concentration or \
duplication I would not see from the holdings list alone.
4. Anything in the data that looks wrong or worth double-checking.

Keep it under 500 words.\
"""

QUESTION = """\
Here is my portfolio report.

<report>
{report}
</report>

My question: {question}\
"""


def build_prompt(report: dict, question: str | None = None) -> str:
    # ensure_ascii=False matters: with the default, ₹ is escaped to "₹"
    # in the JSON, and a model told to copy currency strings verbatim will
    # faithfully reproduce the escape sequence in its prose.
    body = json.dumps(report, indent=2, default=str, ensure_ascii=False)
    return (
        QUESTION.format(report=body, question=question)
        if question
        else DAILY_BRIEF.format(report=body)
    )


def ask(report: dict, question: str | None = None, stream_to_stdout: bool = True,
        provider: str | None = None):
    """Send the computed report to an LLM and return its analysis.

    Streams by default — reasoning over a large report can take a while, and a
    silent multi-minute wait is a bad experience.
    """
    from . import providers

    backend = providers.resolve(provider)
    prompt = build_prompt(report, question)

    def sink(text: str) -> None:
        print(text, end="", flush=True)

    result = backend.generate(SYSTEM, prompt, sink if stream_to_stdout else None)
    if stream_to_stdout:
        print()
    return result


# Published rates in USD per million tokens. Claude figures are current;
# Gemini paid rates are omitted deliberately rather than guessed — the free
# tier is what this key uses, and inventing a number would be worse than
# reporting none.
_RATES: dict[str, tuple[float, float]] = {
    "claude-opus-5": (5.0, 25.0),
    "claude-sonnet-5": (3.0, 15.0),
    "claude-haiku-4-5": (1.0, 5.0),
}


def estimate_cost(report: dict, provider: str | None = None) -> dict:
    """Rough per-run cost, so the bill never surprises you."""
    from . import providers

    backend = providers.resolve(provider)
    # ~4 chars per token is a reasonable approximation for JSON.
    input_tokens = round((len(json.dumps(report)) + len(SYSTEM)) / 4)
    output_tokens = 1_200  # observed range for the daily brief

    out: dict = {
        "provider": backend.name,
        "model": backend.model,
        "approx_input_tokens": input_tokens,
        "approx_output_tokens": output_tokens,
    }

    rates = _RATES.get(backend.model)
    if rates:
        usd = (input_tokens / 1e6) * rates[0] + (output_tokens / 1e6) * rates[1]
        out["approx_usd"] = round(usd, 4)
        out["approx_inr"] = round(usd * 87, 2)  # indicative FX only
    else:
        out["note"] = (
            "No published rate recorded for this model. On Gemini's free tier "
            "the marginal cost is zero, subject to daily request limits."
        )
    return out
