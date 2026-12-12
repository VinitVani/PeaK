import type { Metadata } from "next";
import { ExposureList, ManualLink, RefreshLookThrough } from "@/components/exposure-client";
import { IconCheck, IconInfo, IconLayers } from "@/components/icons";
import { CountUp, Reveal } from "@/components/motion";
import { Badge, Empty, Figure, FigureRow, PageHeader, Section, Td, Th } from "@/components/ui";
import { pageConn } from "@/lib/db";
import { applyLivePrices } from "@/lib/finance";
import { dateShort, inr, inrCompact, pct, timeLabel } from "@/lib/format";
import { readLookThrough } from "@/lib/fund-portfolios";
import { EXPOSURE_KIND_LABELS, KIND_COLOR, type Exposure, type LookHolding } from "@/lib/lookthrough";
import { readPriceCache } from "@/lib/prices";
import { getPortfolio, listHoldings } from "@/lib/queries";

export const metadata: Metadata = { title: "Look-through" };

const TOP_N = 20;

/** One labelled bar per row, scaled to the largest — plain HTML, readable without a chart. */
function Bars({ rows }: { rows: { key: string; name: string; sub?: string; amount: number; pct: number; color: string }[] }) {
  const max = Math.max(...rows.map((r) => r.amount), 1);
  return (
    <ul className="space-y-3.5">
      {rows.map((r) => (
        <li key={r.key} className="text-[13px]">
          <div className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 truncate">
              <span className="font-medium">{r.name}</span>
              {r.sub && <span className="text-muted text-[12px]"> · {r.sub}</span>}
            </span>
            <span className="tnum shrink-0">
              <span className="font-semibold">{pct(r.pct, 2)}</span>
              <span className="text-muted"> · {inrCompact(r.amount)}</span>
            </span>
          </div>
          <div className="h-1 mt-1.5 rounded-full bg-surface-3" aria-hidden>
            <div className="h-full rounded-full grow-x" style={{ width: `${Math.max(0.5, (Math.max(0, r.amount) / max) * 100)}%`, background: r.color }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

const isCompany = (e: Exposure) => e.kind === "equity" || e.kind === "foreign";

export default async function ExposurePage({ searchParams }: PageProps<"/exposure">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { db, profile } = conn;
  const { refreshed } = await searchParams;

  const p = await getPortfolio();
  const holdings = await listHoldings();
  if (!p.latestMonth || holdings.length === 0) {
    return (
      <>
        <PageHeader eyebrow={`${profile.name} · Look-through`} title="What you own" />
        <Empty icon={<IconLayers size={22} />} title="Nothing to look through yet" body="Add your holdings and record a monthly update first. This page then splits each fund into the companies, bonds and cash it holds." />
      </>
    );
  }

  // Same valuation as Overview: live prices where available, else the latest monthly value.
  const linkedIds = new Set(holdings.filter((h) => h.priceSource).map((h) => h.id));
  const live = applyLivePrices(p, await readPriceCache(db), linkedIds);
  const symbolById = new Map(holdings.map((h) => [h.id, h.symbol]));
  const valued: LookHolding[] = p.holdings
    .map((h) => ({ id: h.id, name: h.name, type: h.type, assetClass: h.assetClass, symbol: symbolById.get(h.id) ?? null, value: live.byHolding.get(h.id)?.value ?? h.value }))
    .filter((h) => h.value > 0);

  const { result: lt, status, lastSuccess } = readLookThrough(db, valued);
  const splittable = status.length;
  const fetchedAny = status.some((s) => s.kind !== "pending");

  const companies = lt.exposures.filter(isCompany);
  const top10 = companies.slice(0, 10).reduce((s, e) => s + e.pct, 0);
  const viaFunds = new Set(companies.flatMap((c) => c.via.map((v) => v.holdingId))).size;
  const needsAttention = status.filter((s) => s.kind === "none" || s.kind === "etf" || s.method === "manual" || (s.portfolioError && s.kind === "scheme"));
  const showFigures = splittable > 0 && fetchedAny;

  return (
    <>
      <PageHeader
        eyebrow={`${profile.name} · Look-through`}
        title="What you own"
        subtitle={
          <>
            Your {inrCompact(lt.total)} split into the shares, bonds and cash inside your funds — one line per company, however many funds hold it.
          </>
        }
        action={splittable > 0 ? <RefreshLookThrough profileId={profile.id} label={fetchedAny ? "Refresh fund portfolios" : "Fetch fund portfolios"} /> : undefined}
        figures={
          showFigures ? (
            <FigureRow>
              <Figure
                label="Split into securities"
                value={<CountUp value={lt.total > 0 ? (lt.splitValue / lt.total) * 100 : 0} format="pct" />}
                sub={<>{inrCompact(lt.splitValue)} of {inrCompact(lt.total)} looked through</>}
              />
              <Figure label="Companies you own" value={<CountUp value={companies.length} format="int" />} sub={<>through {viaFunds} holding{viaFunds === 1 ? "" : "s"}</>} />
              <Figure label="Top 10 companies" value={<CountUp value={top10} format="pct" />} sub="of your whole portfolio" />
              <Figure label="Largest company" value={companies[0] ? pct(companies[0].pct, 2) : "—"} sub={<span className="block truncate">{companies[0]?.name ?? "No shares"}</span>} />
            </FigureRow>
          ) : undefined
        }
      />

      {refreshed && (
        <p className="mb-5 inline-flex items-center gap-2 text-[13px] font-medium text-good bg-good-bg px-3 py-2 rounded-lg">
          <IconCheck /> Fund portfolios refreshed.
        </p>
      )}

      {splittable === 0 ? (
        <Empty
          icon={<IconLayers size={22} />}
          title="No funds or shares to split"
          body="Link your mutual funds (AMFI scheme code) and shares (NSE/BSE ticker) to live prices on the Holdings page — those links are how PeaK finds each fund's portfolio."
        />
      ) : !fetchedAny ? (
        <Empty
          icon={<IconLayers size={22} />}
          title="Fetch your funds' portfolios"
          body={`PeaK will match your ${splittable} linked fund${splittable === 1 ? "" : "s"} and shares by scheme code and ticker, then fetch what each fund holds. Funds publish their portfolios monthly.`}
          action={<RefreshLookThrough profileId={profile.id} label="Fetch fund portfolios" />}
        />
      ) : (
        <>
          <p className="flex items-start gap-2 text-[12.5px] text-ink-2">
            <IconInfo size={15} className="mt-0.5 shrink-0 text-muted" />
            <span>
              Fund portfolios{lt.asOf ? ` as of ${dateShort(lt.asOf)}` : ""} from Groww{lastSuccess ? `, fetched ${timeLabel(lastSuccess)}` : ""}. Funds disclose once a month, so the split is month-end while the rupee values are today&apos;s — treat small lines as approximate.
            </span>
          </p>

          <Section
            label="Concentration"
            title={`Your ${Math.min(TOP_N, companies.length)} largest companies`}
            meta={<span>direct shares plus every fund&apos;s slice, of your whole portfolio</span>}
          >
            <Reveal>
              {companies.length ? (
                <Bars rows={companies.slice(0, TOP_N).map((e) => ({ key: e.key, name: e.name, sub: e.via.length > 1 ? `${e.via.length} holdings` : e.via[0]?.name, amount: e.amount, pct: e.pct, color: KIND_COLOR[e.kind] }))} />
              ) : (
                <p className="text-[13px] text-muted">None of your holdings hold shares.</p>
              )}
            </Reveal>
          </Section>

          <Section label="Allocation" title="What it adds up to" meta={<span>every rupee, by what it&apos;s actually in</span>}>
            <Reveal delay={60}>
            <div className="grid gap-x-14 gap-y-8 lg:grid-cols-2">
              <div className="min-w-0">
                <div className="flex h-2.5 rounded-full overflow-hidden gap-[2px] mb-4" aria-hidden>
                  {lt.byKind.filter((k) => k.amount > 0).map((k) => (
                    <div key={k.kind} style={{ width: `${k.pct}%`, background: KIND_COLOR[k.kind] }} />
                  ))}
                </div>
                <ul className="divide-y divide-line text-[13px]">
                  {lt.byKind.map((k) => (
                    <li key={k.kind} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                      <span className="flex items-center gap-2">
                        <span aria-hidden className="w-2 h-2 rounded-full" style={{ background: KIND_COLOR[k.kind] }} />
                        {EXPOSURE_KIND_LABELS[k.kind]}
                      </span>
                      <span className="tnum">
                        <span className="font-semibold">{pct(k.pct)}</span>
                        <span className="text-muted"> · {inrCompact(k.amount)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              {lt.sectors.length > 0 && (
                <div className="min-w-0">
                  <div className="label mb-1">Sectors</div>
                  <p className="text-[12px] text-muted mb-4">Your shares only, direct and through funds.</p>
                  <Bars rows={lt.sectors.slice(0, 10).map((s) => ({ key: s.sector, name: s.sector, amount: s.amount, pct: s.pct, color: KIND_COLOR.equity }))} />
                </div>
              )}
            </div>
            </Reveal>
          </Section>

          {needsAttention.length > 0 && (
            <Section
              label="Unmatched"
              title="Kept as one line"
              meta={<span>PeaK only splits a holding it can match exactly — link one by hand if you know its Groww page</span>}
            >
              <Reveal delay={60} as="div">
              <ul className="divide-y divide-line">
                {needsAttention.map((s) => (
                  <li key={s.holdingId} className="py-3.5 flex flex-wrap items-center justify-between gap-3 text-[13px]">
                    <div className="min-w-0">
                      <div className="font-medium flex items-center gap-2">
                        {s.name}
                        {s.method === "manual" && <Badge tone="accent">Linked by hand</Badge>}
                      </div>
                      <div className="text-[12px] text-muted mt-0.5">
                        {s.kind === "etf"
                          ? "ETF — its portfolio isn't published, so it's shown as one line"
                          : s.method === "manual"
                            ? `Groww page: ${s.target}${s.portfolioError ? ` — ${s.portfolioError}` : ""}`
                            : (s.portfolioError ?? s.error ?? "Not matched")}
                      </div>
                    </div>
                    {s.kind !== "etf" && <ManualLink profileId={profile.id} linkKey={s.key} manual={s.method === "manual"} isFund={s.key.startsWith("mf:")} />}
                  </li>
                ))}
              </ul>
              </Reveal>
            </Section>
          )}

          <Section label="Register" title="Everything you own" meta={<span>click a line to see which holdings it comes through</span>}>
            <Reveal delay={90}>
              <ExposureList rows={lt.exposures} total={lt.total} />
            </Reveal>
          </Section>

          {lt.funds.length > 0 && (
            <Section label="Funds" title="Inside each fund">
              <Reveal delay={120}>
              <div className="divide-y divide-line">
                {lt.funds.map((f) => (
                  <details key={f.holdingId}>
                    <summary className="cursor-pointer py-3 text-[13.5px] flex flex-wrap items-baseline justify-between gap-2 hover:bg-surface-2 transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                      <span className="font-medium min-w-0 truncate">{f.name}</span>
                      <span className="text-muted text-[12.5px] tnum">
                        {inr(f.value)} · {f.rows.length} lines{f.asOf ? ` · as of ${dateShort(f.asOf)}` : ""}
                      </span>
                    </summary>
                    <div className="overflow-x-auto pb-2">
                      <table className="w-full text-[13px]">
                        <thead>
                          <tr className="border-b border-line">
                            <Th>Holding</Th>
                            <Th>Type</Th>
                            <Th align="right">Of the fund</Th>
                            <Th align="right">Your money</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {f.rows.map((r) => (
                            <tr key={r.key} className="border-b border-line last:border-0">
                              <Td className="font-medium">{r.name}</Td>
                              <Td className="text-ink-2 whitespace-nowrap">{EXPOSURE_KIND_LABELS[r.kind]}</Td>
                              <Td align="right" className="tnum">{pct(r.pctOfFund, 2)}</Td>
                              <Td align="right" className={`tnum ${r.amount < 0 ? "text-bad" : ""}`}>{inr(r.amount)}</Td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                ))}
              </div>
              </Reveal>
            </Section>
          )}
        </>
      )}
    </>
  );
}
