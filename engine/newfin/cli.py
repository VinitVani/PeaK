"""Personal portfolio analytics with an AI review layer.

\b
  newfin demo                 explore with synthetic data
  newfin report               parse data/cas/*.pdf and show the analysis
  newfin report --refresh     re-price to today's close first
  newfin ask "<question>"     a team of AI agents investigates and answers
  newfin advise               a single-shot AI review of the computed report
  newfin advise -q "..."      ask a specific question
  newfin advise -p gemini     force a provider (claude | gemini)
  newfin cost                 estimate the API cost of one advise run
  newfin history              past snapshots
  newfin synth-cas            generate a synthetic CAS PDF for testing
  newfin synth-holdings       generate synthetic AMC disclosure files

\b
  newfin policy init          write a first Investment Policy to argue with
  newfin policy check         measure the portfolio against your own rules
  newfin journal add "..."    record a decision and why you made it
  newfin journal list         read the journal back
  newfin agenda show          what you're working on, at most five things
  newfin synth-workspace      a worked policy/journal/agenda to learn from

Every command accepts --demo to run against synthetic data. Look-through and
fund-overlap analysis activate automatically when data/holdings/ contains AMC
monthly portfolio disclosure files.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import click
from rich import box
from rich.console import Console
from rich.markup import escape
from rich.table import Table

from . import analytics, config, market, sample, store
from .journal import DecisionKind
from .models import Portfolio

console = Console()
#: Diagnostics, progress and status go to stderr so `--json` output on stdout
#: stays machine-parseable and pipeable.
err = Console(stderr=True)


def _rupees(x: float) -> str:
    """Indian digit grouping. Single implementation, shared with the report so
    the terminal and the LLM never disagree on how an amount is written."""
    return analytics.inr(x) or "—"


def _load(demo: bool, refresh: bool) -> Portfolio:
    from . import groww

    groww_dir = config.DATA_DIR / "groww"
    statement = None if demo else groww.latest_statement(groww_dir)
    if demo:
        portfolio = sample.build()
    elif statement is not None:
        try:
            portfolio = groww.parse_order_history(statement)
        except groww.GrowwFormatError as exc:
            raise click.ClickException(f"Could not read the Groww statement: {exc}") from exc
        codes_file = groww_dir / "scheme_codes.json"
        known = groww.load_codes(codes_file)
        with err.status("Matching funds to AMFI codes..."):
            mapping = groww.resolve_amfi_codes(
                portfolio, market.mfapi_search, market.nav_history, known=known)
        if mapping != known:
            groww.save_codes(codes_file, mapping)
        # A Groww statement carries no current prices, so always re-price.
        refresh = True
    else:
        from . import ingest

        password = config.cas_password()
        if not password:
            raise click.ClickException(
                "CAS_PASSWORD not set. CAS PDFs are encrypted with your PAN — "
                "copy .env.example to .env and set it. Or use --demo."
            )
        try:
            with err.status("Parsing CAS PDFs..."):
                portfolio = ingest.load_all(config.CAS_DIR, password)
        except FileNotFoundError as exc:
            raise click.ClickException(str(exc)) from exc

    if refresh:
        if demo:
            err.print(
                "[yellow]Note:[/yellow] refreshing synthetic data pairs made-up "
                "unit counts with real NAVs. The mechanism is exercised, but the "
                "resulting totals are meaningless.\n"
            )
        with err.status("Fetching latest NAVs and prices..."):
            stats = market.refresh(portfolio)
        err.print(
            f"[dim]Re-priced: {stats['updated']} fetched, {stats['cached']} cached, "
            f"{stats['failed']} failed, {stats['skipped']} skipped[/dim]\n"
        )
    return portfolio


def _build(portfolio: Portfolio) -> dict:
    """Analytics report, including look-through when disclosure files exist."""
    from . import lookthrough

    holdings, errors = lookthrough.load_holdings_dir(config.HOLDINGS_DIR)
    for message in errors:
        portfolio.warnings.append(f"holdings file: {message}")
    if holdings:
        err.print(
            f"[dim]Loaded {len(holdings)} fund disclosure file(s) for "
            f"look-through.[/dim]"
        )
    return analytics.build_report(portfolio, fund_holdings=holdings or None)


def _render(report: dict) -> None:
    t = report["totals"]

    header = Table.grid(padding=(0, 3))
    header.add_column(style="dim")
    header.add_column(justify="right")
    header.add_row("Value", f"[bold]{_rupees(t['value'])}[/bold]")
    header.add_row("Invested", _rupees(t["invested"]))
    pnl = t["unrealised_pnl"]
    pnl_note = ""
    if t["value_without_cost_basis"] > 0:
        pnl_note = (f" [dim](excludes {_rupees(t['value_without_cost_basis'])} "
                    f"with no cost basis)[/dim]")
    header.add_row(
        "Unrealised P&L",
        f"[{'green' if pnl >= 0 else 'red'}]{_rupees(pnl)}"
        f" ({t['absolute_return_pct']}%)[/]{pnl_note}"
        if t["absolute_return_pct"] is not None else _rupees(pnl),
    )
    if t["portfolio_xirr_pct"] is not None:
        note = ""
        if t["xirr_excludes_value"] > 0:
            note = f" [dim](covers {_rupees(t['xirr_covers_value'])}; " \
                   f"{_rupees(t['xirr_excludes_value'])} has no history)[/dim]"
        header.add_row("XIRR", f"[bold]{t['portfolio_xirr_pct']}%[/bold]{note}")
    else:
        header.add_row("XIRR", "[dim]not computable — no transaction history[/dim]")

    console.print(f"\n[bold]Portfolio as of {report['as_of']}[/bold]")
    console.print(header)

    alloc = Table(title="\nAsset allocation vs target", title_justify="left",
                  header_style="dim")
    alloc.add_column("Class")
    alloc.add_column("Value", justify="right")
    alloc.add_column("Actual", justify="right")
    alloc.add_column("Target", justify="right")
    alloc.add_column("Drift", justify="right")
    alloc.add_column("Action", justify="right")
    for row in report["allocation"]:
        if row["actual_pct"] == 0 and row["target_pct"] == 0:
            continue
        drift = row["drift_pp"]
        style = "yellow" if row["breached_band"] else "dim"
        action = ""
        if row["breached_band"]:
            amt = row["rebalance_amount"]
            action = f"sell {_rupees(amt)}" if amt > 0 else f"buy {_rupees(-amt)}"
        alloc.add_row(
            row["asset_class"],
            _rupees(row["value"]),
            f"{row['actual_pct']}%",
            f"{row['target_pct']}%",
            f"[{style}]{drift:+.1f}pp[/{style}]",
            f"[yellow]{action}[/yellow]",
        )
    console.print(alloc)

    holdings = Table(title="\nHoldings", title_justify="left", header_style="dim")
    holdings.add_column("Name", max_width=44)
    holdings.add_column("Class")
    holdings.add_column("Value", justify="right")
    holdings.add_column("P&L", justify="right")
    holdings.add_column("XIRR", justify="right")
    holdings.add_column("%", justify="right")
    for h in report["holdings"]:
        pnl = h["unrealised_pnl"]
        pnl_cell = (
            f"[{'green' if pnl >= 0 else 'red'}]{_rupees(pnl)}[/]"
            if pnl is not None else "[dim]no cost basis[/dim]"
        )
        holdings.add_row(
            h["name"],
            h["asset_class"],
            _rupees(h["value"]),
            pnl_cell,
            f"{h['xirr_pct']}%" if h["xirr_pct"] is not None else "[dim]n/a[/dim]",
            f"{h['pct_of_portfolio']}%",
        )
    console.print(holdings)

    tax = report["tax"]["summary"]
    tax_table = Table(title="\nCapital gains if sold today (estimate)",
                      title_justify="left", header_style="dim")
    tax_table.add_column("Bucket")
    tax_table.add_column("Amount", justify="right")
    tax_table.add_row("Equity LTCG", _rupees(tax["equity_ltcg"]))
    tax_table.add_row("Equity STCG", _rupees(tax["equity_stcg"]))
    tax_table.add_row("Non-equity LTCG", _rupees(tax["nonequity_ltcg"]))
    tax_table.add_row("Non-equity STCG", _rupees(tax["nonequity_stcg"]))
    tax_table.add_row("LTCG exemption left", _rupees(tax["ltcg_exemption_left"]))
    tax_table.add_row("[bold]Estimated equity tax[/bold]",
                      f"[bold]{_rupees(tax['estimated_equity_tax'])}[/bold]")
    console.print(tax_table)
    console.print("[dim]Non-equity gains are taxed at slab rate — not included "
                  "above. Verify all figures against current law.[/dim]")

    pending = report["tax"]["approaching_long_term"]
    if pending:
        console.print("\n[yellow]Lots turning long-term within 90 days:[/yellow]")
        for p in pending:
            console.print(
                f"  {p['holding'][:50]} — {p['days_to_long_term']} days "
                f"({_rupees(p['unrealised_gain'])} gain)"
            )

    if lt := report.get("look_through"):
        cov = lt["coverage"]
        exp_table = Table(
            title="\nTrue stock exposure (seeing through your funds)",
            title_justify="left", header_style="dim",
        )
        exp_table.add_column("Stock", max_width=34)
        exp_table.add_column("Value", justify="right")
        exp_table.add_column("% of portfolio", justify="right")
        exp_table.add_column("Held via")
        for e in lt["top_exposures"][:10]:
            routes = ", ".join(
                v["fund"].split(" - ")[0] for v in e["held_via"]
            )
            style = "yellow" if e["pct_of_portfolio"] >= 5.0 else ""
            exp_table.add_row(
                e["name"],
                _rupees(e["value"]),
                f"[{style}]{e['pct_of_portfolio']}%[/{style}]" if style
                else f"{e['pct_of_portfolio']}%",
                f"[dim]{routes[:44]}[/dim]",
            )
        console.print(exp_table)
        console.print(
            f"[dim]{lt['distinct_stocks']} distinct stocks. Saw through "
            f"{_rupees(cov['matched_fund_value'])}; "
            f"{_rupees(cov['unmatched_fund_value'])} of fund value has no "
            f"disclosure file, so these are floors, not exact totals.[/dim]"
        )

    if ov := report.get("fund_overlap"):
        flagged = [r for r in ov["pairs"] if r["flagged"]]
        if ov["pairs"]:
            ov_table = Table(title="\nFund overlap", title_justify="left",
                             header_style="dim")
            ov_table.add_column("Fund A", max_width=28)
            ov_table.add_column("Fund B", max_width=28)
            ov_table.add_column("Overlap", justify="right")
            ov_table.add_column("Shared", justify="right")
            for r in ov["pairs"][:8]:
                style = "yellow" if r["flagged"] else "dim"
                ov_table.add_row(
                    r["fund_a"].split(" - ")[0],
                    r["fund_b"].split(" - ")[0],
                    f"[{style}]{r['overlap_pct']}%[/{style}]",
                    str(r["shared_stocks"]),
                )
            console.print(ov_table)
            if flagged:
                console.print(
                    f"[yellow]{len(flagged)} pair(s) above the "
                    f"{ov['threshold_pct']}% flag threshold — those funds are "
                    f"doing much the same job.[/yellow]"
                )

    if report["warnings"]:
        console.print("\n[dim]Warnings:[/dim]")
        for w in report["warnings"][:10]:
            console.print(f"  [dim]· {w}[/dim]")


@click.group(help=__doc__)
def cli() -> None:
    pass


@cli.command(help="Explore with synthetic data — no CAS PDFs needed.")
@click.option("--json", "as_json", is_flag=True, help="Emit raw JSON report.")
def demo(as_json: bool) -> None:
    report = _build(sample.build())
    click.echo(json.dumps(report, indent=2, ensure_ascii=False)) if as_json else _render(report)


@cli.command(help="Parse data/cas/*.pdf and show the full analysis.")
@click.option("--refresh", is_flag=True, help="Re-price to latest close first.")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("--save", is_flag=True, help="Store a snapshot for history.")
@click.option("--json", "as_json", is_flag=True, help="Emit raw JSON report.")
def report(refresh: bool, demo: bool, save: bool, as_json: bool) -> None:
    portfolio = _load(demo, refresh)
    rpt = _build(portfolio)
    if save:
        snap_id = store.save_snapshot(rpt)
        err.print(f"[dim]Saved snapshot #{snap_id}[/dim]")
    click.echo(json.dumps(rpt, indent=2, ensure_ascii=False)) if as_json else _render(rpt)


@cli.command(help="An AI review of the computed report.")
@click.option("--refresh", is_flag=True, help="Re-price to latest close first.")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("-q", "--question", help="Ask something specific.")
@click.option("-p", "--provider", help="claude | gemini. Default: auto-detect.")
def advise(refresh: bool, demo: bool, question: str | None,
           provider: str | None) -> None:
    from . import advisor, providers

    portfolio = _load(demo, refresh)
    rpt = _build(portfolio)
    try:
        backend = providers.resolve(provider)
        err.print(f"[dim]Analysing with {backend.name} / {backend.model}...[/dim]\n")
        result = advisor.ask(rpt, question=question, provider=provider)
    except providers.ProviderError as exc:
        raise click.ClickException(str(exc)) from exc

    if result.input_tokens or result.output_tokens:
        err.print(
            f"\n[dim]{result.model} — {result.input_tokens or '?'} in / "
            f"{result.output_tokens or '?'} out tokens[/dim]"
        )


@cli.command(help="Estimate the API cost of one advise run.")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("-p", "--provider", help="claude | gemini. Default: auto-detect.")
def cost(demo: bool, provider: str | None) -> None:
    from . import advisor, providers

    rpt = _build(_load(demo, refresh=False))
    try:
        est = advisor.estimate_cost(rpt, provider=provider)
    except providers.ProviderError as exc:
        raise click.ClickException(str(exc)) from exc

    console.print(
        f"Provider: [bold]{est['provider']}[/bold]  "
        f"Model: [bold]{est['model']}[/bold]\n"
        f"Approx input tokens: {est['approx_input_tokens']:,}"
    )
    if "approx_usd" in est:
        console.print(
            f"Approx cost per run: [bold]${est['approx_usd']}[/bold] "
            f"(~₹{est['approx_inr']})"
        )
    else:
        console.print(f"[dim]{est['note']}[/dim]")


@cli.command("ask", help="Ask a question. A team of AI agents investigates it.")
@click.argument("question")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("--refresh", is_flag=True, help="Re-price to latest close first.")
@click.option("-p", "--provider", help="claude | gemini. Default: auto-detect.")
@click.option("--trace/--no-trace", default=True,
              help="Show agent and tool activity on stderr.")
@click.option("--no-verify", is_flag=True, help="Skip the critic pass.")
@click.option("--max-specialists", default=4, show_default=True,
              help="Cap concurrent specialities, to bound cost and rate limits.")
def ask(question: str, demo: bool, refresh: bool, provider: str | None,
        trace: bool, no_verify: bool, max_specialists: int) -> None:
    from . import crew, providers, toolkit

    portfolio = _load(demo, refresh)
    ctx = toolkit.build_context(portfolio)
    try:
        backend = providers.resolve_for_agents(provider)
    except providers.ProviderError as exc:
        raise click.ClickException(str(exc)) from exc

    err.print(f"[dim]{backend.name} / {backend.model}[/dim]")
    if backend.limiter.min_interval_s:
        err.print(f"[dim]Pacing calls {backend.limiter.min_interval_s}s apart "
                  f"to stay inside rate limits — this will take a minute.[/dim]")

    # Trace lines contain "[agent]" prefixes, which rich would parse as style
    # tags and silently swallow — escape them.
    from rich.markup import escape

    result = crew.investigate(
        question, ctx, backend,
        trace=(lambda m: err.print(f"[dim]{escape(m)}[/dim]")) if trace else None,
        max_specialists=max_specialists,
        verify=not no_verify,
    )

    console.print()
    console.print(result.answer)

    err.print()
    err.print(f"[dim]{len(result.plan)} specialist(s) · "
              f"{len(result.all_calls)} tool call(s) · "
              f"{result.input_tokens:,} in / {result.output_tokens:,} out tokens"
              f"{' · revised after critique' if result.revised else ''}[/dim]")
    if result.tools_used:
        err.print(f"[dim]tools: {', '.join(result.tools_used)}[/dim]")
    if result.critique and result.critique["problems"]:
        err.print(f"[yellow]critic flagged: "
                  f"{'; '.join(result.critique['problems'][:3])}[/yellow]")
    for e in result.errors:
        err.print(f"[yellow]! {e}[/yellow]")


@cli.command("doctor",
             help="Test whether each provider can actually drive the agents.")
@click.option("-p", "--provider", "only", default=None,
              help="Test one provider. Default: every provider with a key.")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("--no-live-agent", is_flag=True, help="Skip the real-agent check.")
def doctor(only: str | None, demo: bool, no_live_agent: bool) -> None:
    from rich.markup import escape

    from . import doctor as doc
    from . import providers, toolkit

    names = [only] if only else providers.available()
    if not names:
        raise click.ClickException(
            "No API keys found. Set GEMINI_API_KEY, GROQ_API_KEY or "
            "ANTHROPIC_API_KEY in .env"
        )

    ctx = toolkit.build_context(_load(demo, refresh=False)) if not demo else None
    reports = []
    for name in names:
        try:
            backend = providers.resolve_for_agents(name)
        except providers.ProviderError as exc:
            err.print(f"[yellow]{name}: {exc}[/yellow]")
            continue
        console.print(f"\n[bold]{backend.name}[/bold] [dim]/ {backend.model}[/dim]")
        reports.append(doc.run(
            backend, live_agent=not no_live_agent, ctx=ctx,
            trace=lambda m: console.print(escape(m)),
        ))

    table = Table(title="\nSummary", title_justify="left", header_style="dim")
    table.add_column("Provider")
    table.add_column("Model", max_width=28)
    for level in ("completion", "tool_call", "round_trip", "chaining",
                  "scoping", "live_agent"):
        table.add_column(level, justify="center")
    table.add_column("Agents?", justify="center")

    for r in reports:
        cells = []
        for level in ("completion", "tool_call", "round_trip", "chaining",
                      "scoping", "live_agent"):
            chk = next((c for c in r.checks if c.name == level), None)
            cells.append("[dim]-[/dim]" if (chk is None or chk.skipped)
                         else ("[green]ok[/green]" if chk.passed
                               else "[red]fail[/red]"))
        verdict = ("[green]yes[/green]" if r.usable_for_agents
                   else "[red]no[/red]")
        table.add_row(r.provider, r.model, *cells, verdict)
    console.print(table)

    for r in reports:
        for c in r.checks:
            if not c.passed and not c.skipped:
                console.print(f"[yellow]{r.provider}/{c.name}:[/yellow] "
                              f"{escape(c.detail)}")


@cli.command("tools", help="List the tools available to an AI agent.")
@click.option("--schema", is_flag=True, help="Print full JSON schemas.")
def tools_cmd(schema: bool) -> None:
    from . import toolkit

    if schema:
        click.echo(json.dumps(toolkit.specs("anthropic"), indent=2,
                              ensure_ascii=False))
        return

    table = Table(header_style="dim", title="Agent tools", title_justify="left")
    table.add_column("Tool")
    table.add_column("Arguments")
    table.add_column("What it does", max_width=64)
    for t in toolkit.TOOLS:
        required = t.parameters.get("required", [])
        optional = [k for k in t.parameters.get("properties", {})
                    if k not in required]
        args = ", ".join(required + [f"{o}?" for o in optional]) or "—"
        table.add_row(t.name, f"[dim]{args}[/dim]",
                      t.description.split(".")[0] + ".")
    console.print(table)
    console.print(f"[dim]{len(toolkit.TOOLS)} tools. "
                  f"Call one with: newfin tool <name> --args '<json>'[/dim]")


@cli.command("tool", help="Call a single tool directly. Useful for debugging.")
@click.argument("name")
@click.option("--args", "args_json", default=None,
              help="JSON object of arguments, e.g. '{\"window\":\"covid\"}'")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("--refresh", is_flag=True, help="Re-price before running.")
def tool_cmd(name: str, args_json: str | None, demo: bool, refresh: bool) -> None:
    from . import toolkit

    try:
        arguments = json.loads(args_json) if args_json else {}
    except json.JSONDecodeError as exc:
        raise click.ClickException(f"--args is not valid JSON: {exc}") from exc
    if not isinstance(arguments, dict):
        raise click.ClickException("--args must be a JSON object")

    ctx = toolkit.build_context(_load(demo, refresh))
    with err.status(f"Running {name}..."):
        result = toolkit.call(ctx, name, arguments)
    click.echo(json.dumps(result, indent=2, default=str, ensure_ascii=False))


@cli.command("synth-cas", help="Generate a synthetic CAS PDF for testing ingest.")
@click.option("--out", default=None, help="Output path. Default: data/cas/.")
@click.option("--pan", default="ABCDE1234F", help="PDF password (a fake PAN).")
def synth_cas_cmd(out: str | None, pan: str) -> None:
    try:
        from . import synth_cas
    except ImportError as exc:
        raise click.ClickException(
            "reportlab is required. Run: pip install -e '.[dev]'"
        ) from exc

    target = out or str(config.CAS_DIR / "synthetic_cams.pdf")
    path = synth_cas.write_cas(sample.build(), target, pan)
    console.print(f"Wrote [bold]{path}[/bold] (password: {pan})")
    console.print(
        f"[dim]Parse it with:  CAS_PASSWORD={pan} newfin report[/dim]"
    )


@cli.command("synth-holdings",
             help="Generate synthetic AMC portfolio disclosure files.")
def synth_holdings_cmd() -> None:
    try:
        from . import synth_holdings
    except ImportError as exc:
        raise click.ClickException(
            "openpyxl is required. Run: pip install -r requirements.txt"
        ) from exc

    paths = synth_holdings.write_all(config.HOLDINGS_DIR)
    console.print(f"Wrote {len(paths)} disclosure file(s) to "
                  f"[bold]{config.HOLDINGS_DIR}[/bold]:")
    for p in paths:
        console.print(f"  [dim]{p.name}[/dim]")
    console.print("[dim]Look-through and overlap now activate on every "
                  "report.[/dim]")


@cli.command(help="Show stored portfolio snapshots.")
def history() -> None:
    rows = store.recent_snapshots()
    if not rows:
        console.print("[dim]No snapshots yet. Run `newfin report --save`.[/dim]")
        return
    table = Table(header_style="dim")
    table.add_column("#")
    table.add_column("Taken")
    table.add_column("As of")
    table.add_column("Value", justify="right")
    for r in rows:
        table.add_row(str(r["id"]), r["taken_at"][:19], r["as_of"],
                      _rupees(r["total"]))
    console.print(table)


@cli.group("policy", help="Your Investment Policy — the thing everything else "
                         "is measured against.")
def policy_group() -> None:
    pass


@policy_group.command("init", help="Write a first policy to argue with.")
@click.option("--store", default=None, help="Policy directory (default data/policy).")
def policy_init(store: str | None) -> None:
    from . import policy as pol

    store_path = Path(store) if store else pol.DEFAULT_STORE

    existing = pol.current_policy(store_path)
    if existing is not None:
        console.print(
            f"[yellow]A policy already exists — version {existing.version}.[/yellow]\n"
            f"Versions are append-only. Edit "
            f"[bold]{store_path / f'v{existing.version}.yaml'}[/bold], then save it as "
            f"[bold]v{existing.version + 1}.yaml[/bold] with a change_note."
        )
        sys.exit(1)

    path = pol.save_new_version(pol.default_policy(), store_path)
    console.print(f"[green]Wrote {path}[/green]\n")
    console.print(
        "This is a [bold]starting draft, not a recommendation[/bold]. It is worth "
        "very little until the TODOs carry your own words.\n\n"
        "  1. Say what the money is for, and when you need it.\n"
        "  2. Set targets you would defend — not the ones you happen to hold.\n"
        "  3. Give every rule a reason. In a year you will want to break one, "
        "and that reason is the only thing that will argue back.\n\n"
        "Then run [bold]newfin policy check[/bold]."
    )


@policy_group.command("show", help="Show the current policy.")
@click.option("--store", default=None, help="Policy directory (default data/policy).")
def policy_show(store: str | None) -> None:
    from . import policy as pol

    store_path = Path(store) if store else pol.DEFAULT_STORE
    current = pol.current_policy(store_path)
    if current is None:
        console.print(
            "[yellow]No policy yet.[/yellow] Run [bold]newfin policy init[/bold].\n"
            "Without one there is nothing to measure your portfolio against."
        )
        sys.exit(1)

    versions = pol.list_versions(store_path)
    console.print(
        f"[bold]Investment Policy[/bold]  ·  version {current.version} of "
        f"{len(versions)}  ·  effective {current.effective_from}\n"
    )
    console.print(f"[dim]PURPOSE[/dim]   {escape(current.purpose)}")
    console.print(f"[dim]HORIZON[/dim]   {escape(current.horizon_note)}\n")

    table = Table(box=box.SIMPLE, pad_edge=False)
    table.add_column("sleeve")
    table.add_column("target", justify="right")
    table.add_column("band", justify="right")
    for sleeve in current.allocation:
        table.add_row(sleeve.asset_class, f"{sleeve.target_pct:.0f}%",
                      f"±{sleeve.band_pp:.0f}pp")
    console.print(table)

    if current.rules:
        console.print("[dim]RULES[/dim]")
        for rule in current.rules:
            by = "" if rule.proposed_by == "user" else f" [dim](proposed by {rule.proposed_by})[/dim]"
            console.print(f"  · {escape(rule.text)}{by}")
            console.print(f"    [dim]{escape(rule.rationale)}[/dim]")
            console.print(f"    [dim]set {rule.set_on}[/dim]")

    if current.liquidity:
        console.print("\n[dim]LIQUIDITY[/dim]")
        for commitment in current.liquidity:
            console.print(
                f"  · {_rupees(commitment.amount)} by {commitment.by_date}"
                f"  [dim]{escape(commitment.note)}[/dim]"
            )


@policy_group.command("check", help="Measure your portfolio against your policy.")
@click.option("--store", default=None, help="Policy directory (default data/policy).")
@click.option("--demo", is_flag=True, help="Use synthetic data.")
@click.option("--refresh", is_flag=True, help="Re-price to today's close first.")
def policy_check_cmd(store: str | None, demo: bool, refresh: bool) -> None:
    from . import policy as pol
    from .policy_check import Verdict, liquidity_check, policy_check

    store_path = Path(store) if store else pol.DEFAULT_STORE
    current = pol.current_policy(store_path)
    if current is None:
        console.print(
            "[yellow]No policy yet.[/yellow] Run [bold]newfin policy init[/bold].\n"
            "Without one I have nothing to measure your portfolio against."
        )
        sys.exit(1)

    portfolio = _load(demo, refresh)
    result = policy_check(current, portfolio)

    console.print(
        f"[bold]Against your policy[/bold]  ·  version {result.policy_version}"
        f"  ·  {portfolio.as_of}\n"
    )

    table = Table(box=box.SIMPLE, pad_edge=False)
    table.add_column("")
    table.add_column("sleeve")
    table.add_column("actual", justify="right")
    table.add_column("target", justify="right")
    table.add_column("", justify="right")
    for sleeve in result.sleeves:
        breached = sleeve.verdict is Verdict.BREACH
        # Amber for "outside the policy you set", never red — a breach is
        # information, not a fault (docs/07 §6.2).
        mark = "[yellow]![/yellow]" if breached else " "
        drift = (f"[yellow]{sleeve.breach_pp:+.2f}pp[/yellow]" if breached
                 else "[dim]within band[/dim]")
        table.add_row(mark, sleeve.asset_class, f"{sleeve.actual_pct:.2f}%",
                      f"{sleeve.target_pct:.0f}% ±{sleeve.band_pp:.0f}",
                      drift)
    console.print(table)

    for sleeve in result.sleeves:
        if sleeve.verdict is Verdict.BREACH:
            verb = "Move in" if sleeve.rupees_to_fix > 0 else "Take out"
            console.print(
                f"  [dim]{sleeve.asset_class}:[/dim] {verb} "
                f"{_rupees(abs(sleeve.rupees_to_fix))} to reach target."
            )

    if result.rules:
        console.print("\n[bold]Rules[/bold]")
        for rule in result.rules:
            if rule.verdict is Verdict.BREACH:
                console.print(f"  [yellow]![/yellow] {escape(rule.text)}")
                console.print(f"      {escape(rule.detail)}")
                if rule.rupee_impact:
                    console.print(f"      [dim]{_rupees(rule.rupee_impact)} affected[/dim]")
                console.print(f"      [dim]you set this: {escape(rule.rationale)}[/dim]")
            elif rule.verdict is Verdict.MANUAL:
                console.print(f"  [dim]?[/dim] {escape(rule.text)}")
                console.print(f"      [dim]{escape(rule.detail)}[/dim]")
            else:
                console.print(f"  [green]✓[/green] [dim]{escape(rule.text)}[/dim]")

    if current.liquidity:
        console.print("\n[bold]Liquidity[/bold]")
        for check in liquidity_check(current.liquidity, portfolio):
            if check.verdict is Verdict.BREACH:
                console.print(
                    f"  [yellow]![/yellow] {_rupees(check.amount)} by {check.by_date}"
                    f" — short {_rupees(check.shortfall)}"
                )
                console.print(
                    f"      [dim]{_rupees(check.available)} reachable without "
                    f"selling equity[/dim]"
                )
            else:
                console.print(
                    f"  [green]✓[/green] [dim]{_rupees(check.amount)} by "
                    f"{check.by_date}[/dim]"
                )

    console.print()
    if result.ok:
        console.print("[green]Within policy.[/green]")
    else:
        console.print(
            f"[yellow]{result.breaches} breach"
            f"{'es' if result.breaches != 1 else ''} of the policy you wrote.[/yellow]"
        )
    if result.manual_count:
        # Coverage is part of the answer — docs/00 §3.
        console.print(
            f"[dim]{result.manual_count} rule"
            f"{'s' if result.manual_count != 1 else ''} could not be checked "
            f"automatically. Judge {'them' if result.manual_count != 1 else 'it'} "
            f"yourself.[/dim]"
        )


@cli.group("journal", help="What you decided, why, and whether it worked.")
def journal_group() -> None:
    pass


@journal_group.command("add", help="Record a decision, with your reasoning.")
@click.argument("summary")
@click.option("--why", default="", help="Your reasoning. Blank is allowed and honest.")
@click.option("--kind", default="trade",
              type=click.Choice([k.value for k in DecisionKind]),
              help="What sort of decision this was.")
@click.option("--on", "decided_on", default=None,
              help="Date (YYYY-MM-DD). Defaults to today.")
@click.option("--holding", default=None, help="Holding it concerns.")
@click.option("--path", "journal_path", default=None, help="Journal file.")
@click.option("--demo", is_flag=True, help="Use synthetic data for context.")
@click.option("--no-context", is_flag=True,
              help="Skip the portfolio snapshot (faster; loses the retrospective).")
def journal_add(summary: str, why: str, kind: str, decided_on: str | None,
                holding: str | None, journal_path: str | None,
                demo: bool, no_context: bool) -> None:
    from datetime import date as _date

    from . import journal as jrn

    path = Path(journal_path) if journal_path else jrn.DEFAULT_PATH
    when = _date.fromisoformat(decided_on) if decided_on else _date.today()

    portfolio = None
    if not no_context:
        try:
            portfolio = _load(demo, refresh=False)
        except Exception as exc:  # noqa: BLE001 — context is a bonus, never a blocker
            err.print(f"[dim]No portfolio context available ({exc}).[/dim]")

    entry = jrn.append(
        jrn.Decision(kind=jrn.DecisionKind(kind), decided_on=when,
                     summary=summary, rationale=why, holding=holding),
        path, portfolio=portfolio,
    )

    console.print(f"[green]Recorded[/green] [dim]{entry.id}[/dim]  {escape(entry.summary)}")
    if entry.context.get("allocation_pct"):
        parts = ", ".join(f"{k} {v:.1f}%"
                          for k, v in sorted(entry.context["allocation_pct"].items()))
        console.print(
            f"  [dim]context: {_rupees(entry.context['total_value'])} · {parts}[/dim]")
    elif entry.context.get("contemporaneous") is False:
        console.print(f"  [yellow]·[/yellow] [dim]{escape(entry.context['note'])}[/dim]")
    if not entry.rationale.strip():
        console.print(
            "  [dim]No reason recorded. That is allowed — and in a year it will "
            "be the entry you most wish had one.[/dim]"
        )


@journal_group.command("list", help="Read the journal back.")
@click.option("--path", "journal_path", default=None, help="Journal file.")
@click.option("--limit", default=20, help="How many entries (most recent last).")
@click.option("--undocumented", is_flag=True, help="Only entries with no reason.")
def journal_list(journal_path: str | None, limit: int, undocumented: bool) -> None:
    from . import journal as jrn

    path = Path(journal_path) if journal_path else jrn.DEFAULT_PATH
    entries = jrn.undocumented(path) if undocumented else jrn.load_all(path)

    if not entries:
        console.print(
            "[dim]Nothing recorded yet.[/dim]\n\n"
            "Everything else about a decision can be rebuilt from a statement "
            "later — the date, the amount, the fund. Why you did it cannot.\n\n"
            "  [bold]newfin journal add \"Bought X, ₹1.8L\" --why \"...\"[/bold]"
        )
        return

    for entry in entries[-limit:]:
        console.print(
            f"\n[bold]{entry.decided_on}[/bold]  [dim]{entry.kind.value}[/dim]  "
            f"[dim]{entry.id}[/dim]"
        )
        console.print(f"  {escape(entry.summary)}")
        if entry.rationale.strip():
            console.print(f'  [dim]why:[/dim] "{escape(entry.rationale)}"')
        else:
            console.print("  [dim]why: not recorded[/dim]")

        alloc = entry.context.get("allocation_pct") if entry.context else None
        if alloc:
            parts = ", ".join(f"{k} {v:.1f}%" for k, v in sorted(alloc.items()))
            console.print(
                f"  [dim]at the time: "
                f"{_rupees(entry.context['total_value'])} · {parts}[/dim]"
            )
        elif entry.context.get("contemporaneous") is False:
            console.print(f"  [dim]{escape(entry.context['note'])}[/dim]")

        if entry.outcome:
            console.print(f"  [dim]outcome:[/dim] {escape(json.dumps(entry.outcome, ensure_ascii=False))}")
        else:
            console.print("  [dim]outcome: not yet revisited[/dim]")

    blanks = sum(1 for e in entries if not e.rationale.strip())
    console.print(
        f"\n[dim]{len(entries)} decision{'s' if len(entries) != 1 else ''}"
        + (f", {blanks} with no reason recorded" if blanks else "")
        + "[/dim]"
    )


@cli.group("agenda", help="What you're working on. At most five things.")
def agenda_group() -> None:
    pass


@agenda_group.command("show", help="Open items, largest stake first.")
@click.option("--path", "agenda_path", default=None, help="Agenda file.")
@click.option("--all", "show_all", is_flag=True, help="Include closed items.")
def agenda_show(agenda_path: str | None, show_all: bool) -> None:
    from . import agenda as agd

    path = Path(agenda_path) if agenda_path else agd.DEFAULT_PATH
    items = agd.load_all(path) if show_all else agd.open_items(path)

    if not items:
        # docs/11 §4.4 — zero items is a legitimate, common, good outcome and
        # must read as a finished thought, not an empty container.
        console.print("[green]Nothing needs your attention.[/green]\n")
        console.print(
            "[dim]No open items. That is the most common correct answer, and "
            "it is not the same as nothing being tracked.[/dim]"
        )
        return

    for item in items:
        closed = item.status in agd._CLOSED
        mark = "[dim]·[/dim]" if closed else "[yellow]●[/yellow]"
        console.print(f"\n{mark} [bold]{escape(item.title)}[/bold]")

        done = sum(p.get("amount") or 0 for p in item.progress)
        if done and item.rupee_stake:
            console.print(
                f"  {_rupees(done)} of {_rupees(item.rupee_stake)}"
                f"  [dim]({done / item.rupee_stake * 100:.0f}%)[/dim]"
            )
        else:
            console.print(f"  [dim]stake[/dim] {_rupees(item.rupee_stake or 0)}")

        console.print(f"  [dim]why[/dim]  {escape(item.why)}")
        if item.plan:
            console.print(f"  [dim]plan[/dim] {escape(item.plan)}")

        if closed:
            console.print(
                f"  [dim]{item.status.value}: {escape(item.close_reason)}[/dim]"
            )
        else:
            when = f" [dim]on {item.next_step_at}[/dim]" if item.next_step_at else ""
            console.print(f"  [dim]next[/dim] {escape(item.next_step)}{when}")

    open_count = len([i for i in items if i.status not in agd._CLOSED])
    console.print(
        f"\n[dim]{open_count} of {agd.MAX_OPEN} open[/dim]"
    )


@agenda_group.command("add", help="Open an item. Needs a stake and a next step.")
@click.argument("title")
@click.option("--why", required=True, help="Traced to your policy or a finding.")
@click.option("--stake", required=True, type=float, help="Rupees at stake.")
@click.option("--next", "next_step", required=True, help="The next concrete step.")
@click.option("--by", "next_step_at", default=None, help="When (YYYY-MM-DD).")
@click.option("--plan", default="", help="How you intend to work it.")
@click.option("--origin", default="user",
              type=click.Choice(sorted(["policy", "monitoring", "planning",
                                        "review", "journal", "user"])))
@click.option("--path", "agenda_path", default=None, help="Agenda file.")
def agenda_add(title: str, why: str, stake: float, next_step: str,
               next_step_at: str | None, plan: str, origin: str,
               agenda_path: str | None) -> None:
    from datetime import date as _date

    from . import agenda as agd

    path = Path(agenda_path) if agenda_path else agd.DEFAULT_PATH
    try:
        item = agd.save(
            agd.Item(title=title, why=why, rupee_stake=stake, next_step=next_step,
                     next_step_at=_date.fromisoformat(next_step_at) if next_step_at else None,
                     plan=plan, origin=origin),
            path,
        )
    except agd.AgendaError as exc:
        raise click.ClickException(str(exc)) from exc

    console.print(f"[green]Opened[/green] [dim]{item.id}[/dim]  {escape(item.title)}")
    console.print(f"  [dim]{len(agd.open_items(path))} of {agd.MAX_OPEN} open[/dim]")


@agenda_group.command("close", help="Close an item. Always needs a reason.")
@click.argument("item_id")
@click.option("--as", "status", default="done",
              type=click.Choice(["done", "declined", "deferred", "abandoned"]))
@click.option("--reason", required=True, help="Why. A dropped item is data.")
@click.option("--path", "agenda_path", default=None, help="Agenda file.")
def agenda_close(item_id: str, status: str, reason: str,
                 agenda_path: str | None) -> None:
    from . import agenda as agd

    path = Path(agenda_path) if agenda_path else agd.DEFAULT_PATH
    try:
        item = agd.close_item(item_id, agd.ItemStatus(status), reason, path)
    except agd.AgendaError as exc:
        raise click.ClickException(str(exc)) from exc

    console.print(f"[green]{status}[/green]  {escape(item.title)}")
    console.print(
        "  [dim]Worth a journal entry — "
        f"newfin journal add \"{escape(item.title)}\" "
        f"--kind {'advice_declined' if status == 'declined' else 'trade'}[/dim]"
    )


@agenda_group.command("progress", help="Record progress without closing.")
@click.argument("item_id")
@click.option("--note", required=True, help="What you did.")
@click.option("--amount", type=float, default=None, help="Rupees moved.")
@click.option("--path", "agenda_path", default=None, help="Agenda file.")
def agenda_progress(item_id: str, note: str, amount: float | None,
                    agenda_path: str | None) -> None:
    from datetime import date as _date

    from . import agenda as agd

    path = Path(agenda_path) if agenda_path else agd.DEFAULT_PATH
    items = {i.id: i for i in agd.load_all(path)}
    if item_id not in items:
        raise click.ClickException(f"unknown item {item_id!r}")

    item = items[item_id]
    item.progress.append({"date": _date.today().isoformat(), "note": note,
                          "amount": amount})
    agd.save(item, path, update=True)

    done = sum(p.get("amount") or 0 for p in item.progress)
    console.print(f"[green]Recorded.[/green]  {escape(item.title)}")
    if done and item.rupee_stake:
        console.print(
            f"  [dim]{_rupees(done)} of {_rupees(item.rupee_stake)}[/dim]"
        )


@cli.command("synth-workspace",
             help="Generate a worked policy, journal and agenda to learn from.")
@click.option("--out", default="data/demo",
              help="Where to write it (default data/demo).")
@click.option("--force", is_flag=True, help="Overwrite an existing directory.")
def synth_workspace_cmd(out: str, force: bool) -> None:
    import shutil

    from . import synth_workspace

    root = Path(out)
    if root.exists():
        if not force:
            raise click.ClickException(
                f"{root} already exists. Use --force to replace it, or pass "
                f"--out somewhere else. I will not overwrite work you may have "
                f"done."
            )
        shutil.rmtree(root)

    paths = synth_workspace.build(root)

    console.print(f"[green]Wrote a worked example to {root}[/green]\n")
    console.print(
        "Eighteen months of use, against the demo portfolio. It is meant to be "
        "read and copied from — editing someone else's filled-in policy is far "
        "easier than starting from a file of TODOs.\n"
    )
    console.print("[bold]Have a look:[/bold]")
    console.print(f"  newfin policy show   --store {paths['policy']}")
    console.print(f"  newfin policy check  --store {paths['policy']} --demo")
    console.print(f"  newfin journal list  --path  {paths['journal']}")
    console.print(f"  newfin agenda show   --path  {paths['agenda']}")
    console.print(
        "\n[dim]Things worth noticing: policy v2 exists because the journal "
        "revealed something; one journal entry has no reason at all, which is "
        "allowed; one agenda item was abandoned in favour of changing the "
        "policy instead; and Mira is recorded as having been wrong once.[/dim]"
    )
    console.print(
        f"\n[dim]When you write your own: newfin policy init  "
        f"(defaults to data/policy)[/dim]"
    )


def main() -> None:
    try:
        cli()
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
