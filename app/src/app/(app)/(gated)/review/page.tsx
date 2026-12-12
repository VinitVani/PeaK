import type { Metadata } from "next";
import type { ReactNode } from "react";
import { IconAlert, IconCheck, IconSparkles } from "@/components/icons";
import { Reveal } from "@/components/motion";
import { GenerateReviewButton } from "@/components/review-client";
import { Badge, Empty, LinkButton, PageHeader, Section } from "@/components/ui";
import { pageConn } from "@/lib/db";
import { currentMonth, inr, monthLabel, pct, timeLabel } from "@/lib/format";
import { ollamaStatus } from "@/lib/ollama";
import { factsToPrompt, latestReviewFor, listReviews, normaliseFacts, type ReviewFacts, type ReviewRow } from "@/lib/review";
import { readSettings } from "@/lib/settings";

export const metadata: Metadata = { title: "Review" };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Wraps any figure the model wrote that isn't in its facts, so it can't pass as verified. */
function flag(text: string, flagged: string[], key: string): ReactNode {
  if (flagged.length === 0) return text;
  const re = new RegExp(`(${flagged.map(escapeRe).join("|")})`, "g");
  return text.split(re).map((seg, i) =>
    flagged.includes(seg) ? (
      <mark key={`${key}-${i}`} title="This figure isn't in the facts the model was given" className="bg-warn-bg text-warn rounded px-0.5">
        {seg}
      </mark>
    ) : (
      seg
    ),
  );
}

function inline(text: string, flagged: string[], key: string): ReactNode {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) => {
    const bold = part.startsWith("**") && part.endsWith("**") && part.length > 4;
    const inner = bold ? part.slice(2, -2) : part;
    return bold ? <strong key={`${key}-${i}`}>{flag(inner, flagged, `${key}-${i}`)}</strong> : <span key={`${key}-${i}`}>{flag(inner, flagged, `${key}-${i}`)}</span>;
  });
}

/** A deliberately small Markdown renderer: headings, bullets, bold, paragraphs. Nothing else. */
function ReviewMarkdown({ text, flagged }: { text: string; flagged: string[] }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(
        <ul key={`l${blocks.length}`} className="list-disc pl-5 space-y-2">
          {list.map((item, i) => (
            <li key={i}>{inline(item, flagged, `li${blocks.length}-${i}`)}</li>
          ))}
        </ul>,
      );
      list = [];
    }
    if (para.length) {
      blocks.push(<p key={`p${blocks.length}`}>{inline(para.join(" "), flagged, `p${blocks.length}`)}</p>);
      para = [];
    }
  };
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (heading) {
      flush();
      blocks.push(
        <h3 key={`h${blocks.length}`} className="label mt-7 first:mt-0 mb-2.5">
          {heading[1].replace(/\*\*/g, "")}
        </h3>,
      );
    } else if (bullet) {
      if (para.length) flush();
      list.push(bullet[1].replace(/^\[[ x]\]\s*/i, ""));
    } else if (line === "") {
      flush();
    } else {
      if (list.length) flush();
      para.push(line);
    }
  }
  flush();
  return <div className="text-[15px] leading-[1.7] space-y-3.5">{blocks}</div>;
}

/** The evidence behind a review: a ruled definition list plus the verbatim facts pack. */
function FactsSection({ facts }: { facts: ReviewFacts }) {
  const { text } = factsToPrompt(facts);
  return (
    <Section label="Sources" title="What this was based on" meta={<span>the only figures the model was given</span>}>
      <Reveal delay={60}>
      <dl className="divide-y divide-line text-[13px]">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-3">
          <dt className="text-ink-2">Net worth</dt>
          <dd className="text-right min-w-0">
            <span className="font-mono tnum font-medium">{inr(facts.netWorth)}</span>
            <span className="block text-[12px] text-muted mt-0.5">
              {facts.basis} · {facts.holdingsCount} holdings · {facts.monthsTracked} month{facts.monthsTracked === 1 ? "" : "s"} recorded
            </span>
          </dd>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 py-3">
          <dt className="text-ink-2">Cash</dt>
          <dd className="text-right min-w-0">
            <span className="font-mono tnum font-medium">{inr(facts.cash.total)}</span>
            <span className="block text-[12px] text-muted mt-0.5">
              {facts.cash.runwayMonths === null ? "expenses not set" : `${facts.cash.runwayMonths.toFixed(1)} months of expenses · surplus above buffer ${inr(facts.cash.surplus ?? 0)}`}
            </span>
          </dd>
        </div>
        <div className="py-3">
          <dt className="label">Mix vs targets</dt>
        </div>
        {facts.mix.map((m) => (
          <div key={m.assetClass} className="flex items-baseline justify-between gap-6 py-2.5">
            <dt className="text-ink-2 min-w-0 truncate">{m.label}</dt>
            <dd className="font-mono tnum text-right shrink-0">
              {pct(m.pct)}
              <span className="text-muted">{m.target !== null ? ` vs ${pct(m.target, 0)} target` : " · no target"}</span>
            </dd>
          </div>
        ))}
      </dl>
      <details className="mt-5">
        <summary className="cursor-pointer text-[12.5px] font-medium text-ink-2 hover:text-ink rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
          The full facts pack, exactly as the model received it
        </summary>
        <pre className="mt-3 pt-3 border-t border-line font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-ink-2 overflow-x-auto">{text}</pre>
      </details>
      </Reveal>
    </Section>
  );
}

/** The current month's review, set like a typeset memo. */
function ReviewMemo({ r, current }: { r: ReviewRow; current: boolean }) {
  // Older reviews were stored before some facts existed; fill the gaps so they still open.
  const facts = normaliseFacts(JSON.parse(r.facts) as ReviewFacts);
  const actions = JSON.parse(r.actions) as string[];
  const unverified = JSON.parse(r.unverified) as string[];
  return (
    <article>
      <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="font-display text-[24px] leading-tight font-semibold tracking-[-0.01em]">{monthLabel(r.month)} review</h2>
          <p className="font-mono text-[11px] text-muted mt-2">
            Written {timeLabel(r.createdAt)} by {r.model} on this Mac in {Math.round(r.durationMs / 1000)}s
          </p>
        </div>
        <div className="flex gap-2 pb-0.5">
          {current && <Badge tone="good">Current month</Badge>}
          {unverified.length === 0 ? <Badge tone="good">All figures verified</Badge> : <Badge tone="warn">{unverified.length} unverified figure{unverified.length === 1 ? "" : "s"}</Badge>}
        </div>
      </header>
      <div className="border-b border-line mt-4" aria-hidden />

      {unverified.length > 0 && (
        <p role="note" className="mt-5 flex items-start gap-2 text-[12.5px] text-warn max-w-[720px]">
          <IconAlert size={15} className="mt-0.5 shrink-0" />
          <span>
            The model wrote {unverified.join(", ")} — figures that aren&apos;t in the facts it was given. They&apos;re marked below; treat them as the model&apos;s arithmetic, not PeaK&apos;s.
          </span>
        </p>
      )}

      <div className="mt-6 max-w-[720px]">
        <ReviewMarkdown text={r.output} flagged={unverified} />
      </div>

      {actions.length > 0 && (
        <div className="mt-9 max-w-[720px]">
          <div className="label mb-1">Action checklist</div>
          <ul className="divide-y divide-line border-t border-line">
            {actions.map((a, i) => (
              <li key={i} className="flex items-start gap-3 py-3 text-[14px] leading-relaxed">
                <input type="checkbox" className="mt-1 accent-[var(--accent)]" aria-label={`Done: ${a}`} />
                <span>{flag(a, unverified, `a${i}`)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <FactsSection facts={facts} />
    </article>
  );
}

export default async function ReviewPage({ searchParams }: PageProps<"/review">) {
  const conn = await pageConn();
  if (!conn) return null;
  const { db, profile } = conn;
  const { generated } = await searchParams;
  const s = readSettings(db);
  const month = currentMonth();
  const latest = latestReviewFor(db, month);
  const history = listReviews(db).filter((r) => r.id !== latest?.id);
  // Generous: a busy Mac can take a second or two to answer, and a false "not running"
  // would tell the owner their setup is broken when it isn't.
  const status = s.ai ? await ollamaStatus(s.ai.baseUrl, 4000) : null;
  const modelPulled = status?.ok ? status.models.some((m) => m === s.ai!.model || m.split(":")[0] === s.ai!.model) : false;

  return (
    <>
      <PageHeader eyebrow={`${profile.name} · Monthly review`} title="Review" subtitle="A local model reads PeaK's numbers and writes what stands out and what to do about it. Every figure it uses is checked against those numbers." />

      {generated && (
        <p className="mb-5 inline-flex items-center gap-2 text-[13px] font-medium text-good bg-good-bg px-3 py-2 rounded-lg">
          <IconCheck /> Review written.
        </p>
      )}

      {!s.ai ? (
        <Empty
          icon={<IconSparkles size={22} />}
          title="Set up the local model"
          body="PeaK uses Ollama, which runs models entirely on this Mac. Install it, pull a model, then pick the model under Settings → Monthly review."
          action={<LinkButton href="/settings">Open Settings</LinkButton>}
        />
      ) : (
        <>
          <div className="mb-10 flex flex-wrap items-center justify-between gap-4 pb-5 border-b border-line">
            <div className="text-[13px]">
              {status?.ok ? (
                modelPulled ? (
                  <span className="inline-flex items-center gap-2 text-good">
                    <IconCheck size={15} /> Ollama is running · model <span className="font-medium">{s.ai.model}</span> is ready
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-2 text-warn">
                    <IconAlert size={15} /> Ollama is running, but <span className="font-medium">{s.ai.model}</span> isn&apos;t pulled — run <code className="font-mono">ollama pull {s.ai.model}</code>
                  </span>
                )
              ) : (
                <span className="inline-flex items-center gap-2 text-bad">
                  <IconAlert size={15} /> {status?.reason ?? "Ollama isn't reachable"} — open the Ollama app or run <code className="font-mono">ollama serve</code>
                </span>
              )}
            </div>
            <GenerateReviewButton profileId={profile.id} model={s.ai.model} hasReview={latest !== null} />
          </div>

          {latest ? (
            <Reveal>
              <ReviewMemo r={latest} current />
            </Reveal>
          ) : (
            <Empty icon={<IconSparkles size={22} />} title={`No review for ${monthLabel(month)} yet`} body="Write one whenever you like — the end of the month, after recording your monthly update, is the natural moment. Each review is kept, so you can look back at what you decided and why." />
          )}

          {history.length > 0 && (
            <Section label="Archive" title="Earlier reviews">
              <Reveal delay={90}>
              <div className="divide-y divide-line">
                {history.map((r) => (
                  <details key={r.id}>
                    <summary className="cursor-pointer py-3 text-[13.5px] font-medium flex flex-wrap items-baseline justify-between gap-2 hover:bg-surface-2 transition-colors rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent">
                      <span>{monthLabel(r.month)}</span>
                      <span className="font-mono text-[11px] text-muted font-normal">{timeLabel(r.createdAt)} · {r.model}</span>
                    </summary>
                    <div className="pt-2 pb-6 max-w-[720px]">
                      <ReviewMarkdown text={r.output} flagged={JSON.parse(r.unverified) as string[]} />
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
