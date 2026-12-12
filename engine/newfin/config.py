"""Configuration and paths. Reads .env without pulling in a dependency."""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
CAS_DIR = DATA_DIR / "cas"
#: AMC monthly portfolio disclosure files, for look-through / overlap analysis.
HOLDINGS_DIR = DATA_DIR / "holdings"
DB_PATH = DATA_DIR / "newfin.db"

# Opus 5 by default on Claude. Set NEWFIN_CLAUDE_MODEL=claude-sonnet-5 for
# cheaper routine runs ($3/$15 per MTok vs $5/$25), at some cost to depth.
DEFAULT_CLAUDE_MODEL = "claude-opus-5"
# Newest Flash tier — best quality, but its free-tier allowance is only ~20
# requests/day, which is fine for single-shot `advise` (1-2 calls per run).
DEFAULT_GEMINI_MODEL = "gemini-3.6-flash"
# Agent crews make ~15 calls per question, so they need a model with a much
# larger daily free allowance. Quotas are per-model, so this draws on a
# separate budget from the one above.
DEFAULT_GEMINI_AGENT_MODEL = "gemini-2.5-flash"
# Groq free tier: 1,000 requests/day, tool calling, no daily-quota cliff.
# Model choice is driven by `newfin doctor` results, not by size:
#   llama-3.3-70b   fails chaining — calls one tool, then answers without it
#   qwen3.6-27b     chains, but emits its chain of thought INSIDE `content`.
#                   At an 8k TPM output cap that truncates mid-<think>, and
#                   stripping the reasoning leaves an empty answer.
#   gpt-oss-120b    chains AND returns reasoning in a separate `reasoning`
#                   field, so `content` is always clean prose.
DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b"


def _load_dotenv() -> None:
    env_file = ROOT / ".env"
    if not env_file.exists():
        return
    for raw in env_file.read_text().splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        # Existing env vars win, so `FOO=x python -m newfin` still overrides.
        os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


_load_dotenv()
DATA_DIR.mkdir(exist_ok=True)
CAS_DIR.mkdir(exist_ok=True)
HOLDINGS_DIR.mkdir(exist_ok=True)


def cas_password() -> str | None:
    return os.environ.get("CAS_PASSWORD")


def anthropic_key() -> str | None:
    return os.environ.get("ANTHROPIC_API_KEY")


def gemini_key() -> str | None:
    # GOOGLE_API_KEY is the google-genai SDK's own convention; accept both.
    return os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")


def groq_key() -> str | None:
    return os.environ.get("GROQ_API_KEY")


def groq_model() -> str:
    return os.environ.get("NEWFIN_GROQ_MODEL", DEFAULT_GROQ_MODEL)


def provider() -> str | None:
    """Explicit provider choice, or None to auto-detect from available keys."""
    return os.environ.get("NEWFIN_PROVIDER") or None


def claude_model() -> str:
    return os.environ.get("NEWFIN_CLAUDE_MODEL", DEFAULT_CLAUDE_MODEL)


def gemini_model() -> str:
    return os.environ.get("NEWFIN_GEMINI_MODEL", DEFAULT_GEMINI_MODEL)


def agent_model(provider_name: str) -> str | None:
    """Model to use for multi-agent runs, which are call-heavy.

    Returns None to mean "use the provider's normal model" — Claude has no
    per-model daily cap to work around.
    """
    if provider_name == "gemini":
        return os.environ.get("NEWFIN_GEMINI_AGENT_MODEL",
                              DEFAULT_GEMINI_AGENT_MODEL)
    if provider_name == "groq":
        # Groq has no per-model daily cliff to work around.
        return os.environ.get("NEWFIN_GROQ_AGENT_MODEL") or None
    return os.environ.get("NEWFIN_CLAUDE_AGENT_MODEL") or None


# --- Target allocation -------------------------------------------------------
# Edit to match your investment policy. Drift is measured against this.
TARGET_ALLOCATION: dict[str, float] = {
    "equity": 0.65,
    "debt": 0.25,
    "gold": 0.05,
    "international": 0.05,
}

#: Rebalance only when a sleeve drifts more than this from target, in
#: percentage points. Narrow bands cause churn and tax drag.
REBALANCE_BAND_PCT = 5.0

#: Flag a pair of funds whose common-holdings weight exceeds this. Above
#: ~30% two funds are doing substantially the same job.
OVERLAP_FLAG_PCT = 30.0

# --- Tax constants -----------------------------------------------------------
# India, FY 2025-26 rules as understood at time of writing. VERIFY against the
# current Finance Act before acting on any number this produces.
#: Which Finance Act these constants encode. Travels with every tax figure so
#: "verify against current law" names the law that was assumed — a rate alone
#: does not tell a reader which year it came from.
TAX_RULES_AS_OF = "Finance Act 2025 (FY 2025-26)"

EQUITY_LTCG_MONTHS = 12  # holding period for long-term on equity/equity MF
NONEQUITY_LTCG_MONTHS = 24
EQUITY_LTCG_RATE = 0.125  # 12.5% above the annual exemption
EQUITY_LTCG_EXEMPTION = 125_000.0  # per financial year
EQUITY_STCG_RATE = 0.20
