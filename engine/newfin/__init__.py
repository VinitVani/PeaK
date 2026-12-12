"""NewFin — a personal portfolio analytics and AI review tool for Indian investors.

Data flows one way:

    CAS PDFs ──► ingest ──► Portfolio ──► market.refresh ──► analytics
                                                                 │
                                                                 ▼
                                                        report (facts)
                                                                 │
                                                                 ▼
                                                        advisor (Claude)

The analytics layer computes every number. The advisor only explains them.
"""

#: Stamped onto every `report_snapshots` row as `core_version`, and read by
#: `api.services.reporting.get_or_compute` to decide whether a cached report is
#: still current.
#:
#: **Bump this whenever `build_report`'s payload changes shape**, not only when
#: a number changes. Adding `holdings[].invested_inr` without bumping left the
#: cache serving snapshots that lacked the field, so the Invested column
#: rendered blank — from a cache with no other expiry.
#:
#: 0.2.0 — holdings carry `invested_inr` (DESIGN_RULES.md rule 3).
#: 0.3.0 — tax carries its coverage (`covers_value`/`excludes_value`) and the
#:         `basis` it assumed.
__version__ = "0.3.0"
