"""Generate a worked policy, journal and agenda for the demo portfolio.

Companion to `synth_cas` and `synth_holdings`. Those produce input data; this
produces the *relationship* artefacts — what eighteen months of actually using
NewFin leaves behind.

It exists to be read, not just to exist. Writing a policy from a file of TODOs
is hard; editing someone else's filled-in one is easy. So the sample is
deliberately instructive:

  - Two policy versions, where the second was driven by what the journal
    revealed — the feedback loop docs/11 §2.3 describes.
  - Journal entries of mixed quality, including one with no reason at all,
    because a blank `why` is a legitimate entry and the sample should show it.
  - An honest policy-change entry ("I feel like I'm missing out") — the kind of
    admission that makes a journal worth keeping.
  - An agenda with progress recorded, one item done, and one abandoned in
    favour of changing the policy instead.

Every figure is consistent with `newfin.sample.build()`, so `policy check` run
against `--demo` reports real breaches rather than invented ones.
"""

from __future__ import annotations

from datetime import date
from pathlib import Path

from . import agenda as agd
from . import journal as jrn
from . import policy as pol

#: Matches newfin.sample.build() — total ₹45,41,156.
_NIPPON = "Nippon India Small Cap Fund - Direct Growth"
_ICICI_BOND = "ICICI Prudential Corporate Bond Fund - Direct Growth"


def _policy_v1() -> pol.Policy:
    return pol.Policy(
        version=1,
        purpose=(
            "Retirement, mostly. ₹15L of this is ring-fenced for a house "
            "deposit and should not be treated as long-term money."
        ),
        horizon_note=(
            "15+ years for the main book. March 2028 for the deposit — firm, "
            "we have already picked the area."
        ),
        allocation=[
            pol.Sleeve("equity", 65.0, 5.0),
            pol.Sleeve("debt", 25.0, 5.0),
            pol.Sleeve("gold", 5.0, 2.0),
            pol.Sleeve("international", 5.0, 2.0),
        ],
        rules=[
            pol.Rule(
                id="no-regular-plans",
                text="Direct plans only.",
                rationale=(
                    "My old Axis Bluechip Regular holding cost about ₹18,000 in "
                    "commission before I noticed, and would have cost roughly "
                    "₹3.4L over ten years. There is no version of this I am "
                    "comfortable with."
                ),
                set_on=date(2025, 1, 15),
                check={"kind": "no_plan_type", "plan": "regular"},
            ),
            pol.Rule(
                id="no-sector-funds",
                text="No sector or thematic funds.",
                rationale=(
                    "I do not have a view on which sector wins, and buying one "
                    "means pretending I do."
                ),
                set_on=date(2025, 1, 15),
            ),
        ],
        liquidity=[
            pol.LiquidityCommitment(1_500_000.0, date(2028, 3, 31), "House deposit"),
        ],
        review_cadence="quarterly",
        review_triggers=[
            "any sleeve outside its band",
            "a single holding above 15% of the book",
            "a fund changes manager or SEBI category",
        ],
        change_note="",
        effective_from=date(2025, 1, 15),
    )


def _policy_v2() -> pol.Policy:
    """Driven by what the journal turned up — the loop docs/11 §2.3 describes."""
    policy = _policy_v1()
    policy.rules.append(
        pol.Rule(
            id="no-single-holding-above-15",
            text="No single holding above 15% of the book.",
            rationale=(
                "Nippon Small Cap drifted to 28% without me deciding anything. "
                "That is concentration I would never have chosen deliberately."
            ),
            set_on=date(2025, 11, 20),
            check={"kind": "max_holding_pct", "max_pct": 15.0},
        )
    )
    policy.rules.append(
        pol.Rule(
            id="lumpsum-needs-a-reason",
            text="No lumpsum above ₹1,00,000 without writing the reason down first.",
            rationale=(
                "Three of my last four lumpsums went in within 3% of a "
                "12-month high. I am not good at this, and the evidence is in "
                "my own journal."
            ),
            set_on=date(2025, 11, 20),
            proposed_by="mira",
            check=None,
        )
    )
    policy.change_note = (
        "Added a 15% concentration ceiling after Nippon Small Cap drifted to "
        "28%, and a lumpsum rule after the journal showed three of four "
        "lumpsums landing near local highs."
    )
    policy.effective_from = date(2025, 11, 20)
    return policy


def _journal_entries() -> list[tuple[jrn.Decision, dict | None]]:
    """(decision, outcome-or-None), in the order they were recorded."""
    return [
        (
            jrn.Decision(
                kind=jrn.DecisionKind.TRADE,
                decided_on=date(2024, 11, 8),
                summary="Bought Motilal Oswal Nasdaq 100 FOF, ₹1,80,000 lumpsum",
                rationale=(
                    "Wanted US tech exposure. International was around 1% "
                    "against a 5% target, and a bonus had been sitting in "
                    "savings for about two months. I did not check where the "
                    "index was trading."
                ),
                holding="Motilal Oswal Nasdaq 100 FOF - Direct Growth",
            ),
            {
                "xirr_pct": -6.05,
                "read": (
                    "The fund choice was fine — the category is up 11% over the "
                    "same period. The entry point was not. The same money as six "
                    "monthly tranches would be ₹1,91,400. Cost of the lumpsum: "
                    "₹22,280."
                ),
                "reviewed_on": "2026-07-27",
            },
        ),
        (
            jrn.Decision(
                kind=jrn.DecisionKind.POLICY,
                decided_on=date(2025, 1, 15),
                summary="Wrote the first Investment Policy",
                rationale=(
                    "Got tired of not knowing whether I was doing well. Picked "
                    "65/25/5/5 because the deposit means I cannot be all-equity."
                ),
            ),
            None,
        ),
        (
            jrn.Decision(
                kind=jrn.DecisionKind.TRADE,
                decided_on=date(2025, 3, 12),
                summary="Did nothing through the March drawdown",
                rationale=(
                    "Down about 14% and I wanted to sell. Did not. Nothing "
                    "about a 15-year horizon changed in three weeks."
                ),
            ),
            {
                "read": "Recovered within five months. Doing nothing was right.",
                "reviewed_on": "2025-09-01",
            },
        ),
        (
            # Deliberately blank. A `why: not recorded` entry is legitimate,
            # and the sample should show one rather than pretending everyone
            # always writes their reasoning down.
            jrn.Decision(
                kind=jrn.DecisionKind.TRADE,
                decided_on=date(2025, 6, 20),
                summary="Added ₹1,50,000 to Nippon India Small Cap",
                rationale="",
                holding=_NIPPON,
            ),
            None,
        ),
        (
            jrn.Decision(
                kind=jrn.DecisionKind.ADVICE_DECLINED,
                decided_on=date(2025, 9, 5),
                summary="Declined rebalancing into debt",
                rationale=(
                    "Debt looks expensive with rates where they are. I would "
                    "rather wait a quarter. If I am wrong this costs maybe ₹15k."
                ),
                mira_position=(
                    "Recommended moving ₹3L to the debt sleeve; it was 11pp "
                    "under target and the 2028 deposit was uncovered."
                ),
            ),
            {
                "read": (
                    "Equity ran 9% over the next quarter, so waiting helped by "
                    "roughly ₹27,000. You were right and I was wrong — though "
                    "the deposit is still uncovered, which was the actual point."
                ),
                "reviewed_on": "2026-01-10",
            },
        ),
        (
            jrn.Decision(
                kind=jrn.DecisionKind.POLICY,
                decided_on=date(2025, 11, 20),
                summary="Added a 15% concentration ceiling and a lumpsum rule",
                rationale=(
                    "Nippon hit 28% and I had not decided that. Also, seeing "
                    "three of four lumpsums land near highs in my own journal "
                    "was uncomfortable enough to write a rule about it."
                ),
            ),
            None,
        ),
        (
            jrn.Decision(
                kind=jrn.DecisionKind.ADVICE_ACCEPTED,
                decided_on=date(2026, 2, 14),
                summary="Started a ₹45,000/month SIP into ICICI Corporate Bond",
                rationale=(
                    "The deposit is 25 months out and the debt sleeve covers "
                    "less than a third of it. Deploying from savings rather "
                    "than selling equity, which would realise ₹1,84,000 of LTCG."
                ),
                holding=_ICICI_BOND,
                mira_position=(
                    "Recommended ₹45,000/month as the amount that clears the "
                    "2028 deposit in 92% of simulated paths."
                ),
            ),
            None,
        ),
    ]


def _agenda_items() -> list[tuple[agd.Item, list[dict], tuple[agd.ItemStatus, str] | None]]:
    """(item, progress-records, close-or-None)."""
    return [
        (
            agd.Item(
                title="Rebuild the debt sleeve to 25%",
                why=(
                    "Debt is 9.72% against my 25% target, and the March 2028 "
                    "deposit needs ₹15L liquid. Currently short ₹10,58,405."
                ),
                rupee_stake=558_405.0,
                plan=(
                    "Deploy from new savings, not by selling equity — selling "
                    "would realise ₹1,84,000 of LTCG."
                ),
                next_step="₹45,000/month standing instruction, continuing",
                next_step_at=date(2026, 9, 1),
                origin="policy",
                policy_version=2,
            ),
            [
                {"date": "2026-02-14", "note": "ICICI Corporate Bond SIP started",
                 "amount": 45_000.0},
                {"date": "2026-05-14", "note": "Three instalments through",
                 "amount": 135_000.0},
            ],
            None,
        ),
        (
            agd.Item(
                title="Bring Nippon Small Cap under the 15% ceiling",
                why=(
                    "It is 31.52% of the book against the 15% ceiling I set in "
                    "policy v2. I did not choose this concentration."
                ),
                rupee_stake=750_292.0,
                plan=(
                    "Trim gradually rather than in one go — a single sale "
                    "realises the whole gain in one financial year."
                ),
                next_step=(
                    "Sell ₹1,25,000 worth in April, inside next year's LTCG "
                    "exemption"
                ),
                next_step_at=date(2027, 4, 5),
                origin="policy",
                policy_version=2,
            ),
            [],
            None,
        ),
        (
            agd.Item(
                title="Use this year's LTCG exemption",
                why="₹1,25,000 of gain can be realised tax-free and expires 31 March.",
                rupee_stake=125_000.0,
                next_step="Harvest from UTI Nifty 50, which has the oldest lots",
                next_step_at=date(2027, 3, 15),
                origin="monitoring",
            ),
            [],
            None,
        ),
        (
            agd.Item(
                title="Exit the Axis Bluechip Regular holding",
                why="Regular plan, costing roughly 0.75% a year forever.",
                rupee_stake=214_000.0,
                next_step="Switch to the Direct plan of the same scheme",
                origin="policy",
                policy_version=1,
            ),
            [],
            (agd.ItemStatus.DONE,
             "Switched in August 2025. Saves roughly ₹3.4L over ten years."),
        ),
        (
            agd.Item(
                title="Raise international exposure to 5%",
                why="International is 3.57% against a 5% target.",
                rupee_stake=65_000.0,
                next_step="Add to the Nasdaq FOF",
                origin="policy",
            ),
            [],
            (agd.ItemStatus.ABANDONED,
             "Within the ±2pp band, so not actually a breach. This was a worry "
             "rather than work, and it was crowding out the debt gap."),
        ),
    ]


def build(root: Path) -> dict[str, Path]:
    """Write a worked policy, journal and agenda under `root`."""
    policy_dir = root / "policy"
    journal_path = root / "journal" / "journal.jsonl"
    agenda_path = root / "agenda" / "agenda.jsonl"

    pol.save_new_version(_policy_v1(), policy_dir)
    pol.save_new_version(_policy_v2(), policy_dir)

    for decision, outcome in _journal_entries():
        jrn.append(decision, journal_path, portfolio=None)
        if outcome:
            jrn.record_outcome(decision.id, outcome, journal_path)

    for item, progress, close in _agenda_items():
        item.progress = progress
        agd.save(item, agenda_path)
        if close:
            status, reason = close
            agd.close_item(item.id, status, reason, agenda_path)

    return {
        "policy": policy_dir,
        "journal": journal_path,
        "agenda": agenda_path,
    }
