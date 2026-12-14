"""Configuration and paths. Reads .env without pulling in a dependency."""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
#: AMC monthly portfolio disclosure files, for look-through / overlap analysis.
HOLDINGS_DIR = DATA_DIR / "holdings"
#: Price cache (market data only, never portfolio data).
DB_PATH = DATA_DIR / "newfin.db"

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
HOLDINGS_DIR.mkdir(exist_ok=True)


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
