"""peAk's analytics engine, for Indian investors.

Data flows one way:

    Groww reports ──► groww / groww_stocks ──► Portfolio ──► market.refresh ──► analytics
                                                                                   │
                                                                                   ▼
                                                              report and tools (computed facts)

The engine computes every number. Anything that explains them (a dashboard, a
language model) only reads what was computed here.
"""

#: Reported by the service's /health. Bump when a report or tool payload changes shape.
__version__ = "0.4.0"
