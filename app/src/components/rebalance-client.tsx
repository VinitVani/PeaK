"use client";

import { useEffect, useRef, useState } from "react";
import { Button, ClassDot, Figure, FigureRow, LinkButton } from "@/components/ui";
import { inr, pct } from "@/lib/format";
import { buildRebalancePlan, PLAN_RULES, type ClassPosition, type RebalanceMove } from "@/lib/plan";
import { ASSET_CLASSES, type AssetClass, type Settings } from "@/lib/types";

/**
 * The what-if rebalancer: type an amount of new money, optionally allow switching
 * between classes, and watch the drift close. All arithmetic is lib/plan's
 * buildRebalancePlan — pure and fast, so every keystroke recomputes the whole plan.
 * This file only lays the answer out; the house rules stay in PLAN_RULES.
 */
export function RebalanceClient({
  positions,
  targets,
  classLabels,
}: {
  positions: ClassPosition[];
  targets: Settings["targets"];
  classLabels: Record<string, string>;
}) {
  const [moneyText, setMoneyText] = useState("0");
  const [allowSelling, setAllowSelling] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimer.current) clearTimeout(copyTimer.current);
  }, []);

  const hasTargets = ASSET_CLASSES.some((c) => (targets[c] ?? 0) > 0);
  if (!hasTargets) {
    return (
      <div>
        <p className="max-w-xl text-[13.5px] leading-relaxed text-ink-2">
          Targets say what this portfolio should look like — set a percentage per asset class once, and this desk turns any amount of new money into a concrete plan.
        </p>
        <div className="mt-4">
          <LinkButton href="/settings" variant="secondary">
            Set allocation targets first
          </LinkButton>
        </div>
      </div>
    );
  }

  const newMoney = Math.max(0, Number(moneyText) || 0);
  const plan = buildRebalancePlan(positions, targets, newMoney, allowSelling);
  const improves = plan.driftAfter < plan.driftBefore - 0.05;
  const driftChange = plan.driftBefore - plan.driftAfter;

  // Remaining shortfall after the plan, computed exactly the way lib/plan sizes targets:
  // against the targeted pool (untargeted rupees stay where they are).
  const targeted = ASSET_CLASSES.filter((c) => (targets[c] ?? 0) > 0);
  const targetedSet = new Set<AssetClass>(targeted);
  const untargetedValue = positions.filter((p) => !targetedSet.has(p.assetClass)).reduce((t, p) => t + p.value, 0);
  const targetSum = targeted.reduce((t, c) => t + (targets[c] ?? 0), 0) || 1;
  const pool = plan.totalAfter - untargetedValue;
  const afterOf = (c: AssetClass) => plan.after.find((p) => p.assetClass === c)?.value ?? 0;
  const remainingUnder = targeted.reduce((t, c) => t + Math.max(0, (pool * (targets[c] ?? 0)) / targetSum - afterOf(c)), 0);

  const valueOf = (c: AssetClass) => positions.find((p) => p.assetClass === c)?.value ?? 0;
  const rows = ASSET_CLASSES.filter((c) => (targets[c] ?? 0) > 0 || valueOf(c) > 0).map((c) => {
    // All shares of the same whole (totalAfter), so the two fills and the target tick
    // sit on one scale — the same basis as Portfolio's allocation bars.
    const share = (v: number) => (plan.totalAfter > 0 ? (v / plan.totalAfter) * 100 : 0);
    return {
      assetClass: c,
      nowPct: share(valueOf(c)),
      afterPct: share(afterOf(c)),
      targetPct: (targets[c] ?? 0) > 0 ? (targets[c] as number) : null,
    };
  });

  const moveLabel = (m: RebalanceMove) => `${m.from === "new-money" ? "New money" : classLabels[m.from] ?? m.from} → ${classLabels[m.to] ?? m.to}`;

  const copyChecklist = async () => {
    try {
      await navigator.clipboard.writeText(plan.moves.map((m) => `- ${moveLabel(m)}: ${inr(m.amount)}`).join("\n"));
      setCopied(true);
      if (copyTimer.current) clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable (permissions, insecure context) — the list stays on screen.
    }
  };

  return (
    <div className="min-w-0">
      {/* Controls */}
      <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
        <label className="flex flex-col gap-1.5 text-[13px]">
          <span className="font-medium text-ink">New money to deploy (₹)</span>
          <input
            type="number"
            min={0}
            step={1000}
            inputMode="numeric"
            value={moneyText}
            onChange={(e) => setMoneyText(e.target.value)}
            className="w-44"
            aria-label="New money to deploy in rupees"
          />
        </label>
        <label className="flex items-center gap-2.5 pb-2.5 text-[13px] font-medium text-ink cursor-pointer">
          <input
            type="checkbox"
            checked={allowSelling}
            onChange={(e) => setAllowSelling(e.target.checked)}
            className="h-4 w-4 accent-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-page"
          />
          Okay to sell / switch between classes
        </label>
      </div>

      {/* Readout: drift before → after, then the per-class tracks */}
      <div aria-live="polite" className="mt-8 min-w-0">
        <FigureRow>
          <Figure label="Drift now" value={`${plan.driftBefore.toFixed(1)}pp`} sub="vs your targets" />
          <Figure
            label="After this plan"
            value={<span className={improves ? "text-good" : undefined}>{plan.driftAfter.toFixed(1)}pp</span>}
            delta={{
              value: driftChange,
              text: Math.abs(driftChange) < 0.05 ? "no change" : `${Math.abs(driftChange).toFixed(1)}pp ${driftChange > 0 ? "less" : "more"} drift`,
            }}
          />
        </FigureRow>

        <ul className="mt-7 space-y-3.5">
          {rows.map((r) => (
            <li key={r.assetClass} className="flex items-center gap-3 text-[13px]">
              <span className="flex w-24 shrink-0 items-center gap-2 sm:w-28">
                <ClassDot assetClass={r.assetClass} />
                <span className="min-w-0 truncate font-medium">{classLabels[r.assetClass] ?? r.assetClass}</span>
              </span>
              <span className="relative h-1.5 min-w-0 flex-1 rounded-full bg-surface-3" aria-hidden>
                {/* After (solid) below, now (translucent) above: growth shows as solid beyond
                    the translucent fill, trims as a translucent tail past the solid one. */}
                <span
                  className="absolute inset-y-0 left-0 rounded-full"
                  style={{ width: `${Math.min(100, r.afterPct)}%`, background: `var(--c-${r.assetClass})` }}
                />
                <span
                  className="absolute inset-y-0 left-0 rounded-full opacity-40"
                  style={{ width: `${Math.min(100, r.nowPct)}%`, background: `var(--c-${r.assetClass})` }}
                />
                {r.targetPct !== null && (
                  <span
                    className="absolute -top-1 h-3.5 w-[2px]"
                    style={{ left: `${Math.min(100, r.targetPct)}%`, background: "var(--ink)" }}
                  />
                )}
              </span>
              <span className="tnum shrink-0 text-right text-[12px] text-ink-2">
                {pct(r.nowPct)} → <span className="font-medium text-ink">{pct(r.afterPct)}</span>
                <span className="text-muted"> · {r.targetPct !== null ? `target ${pct(r.targetPct, 0)}` : "no target"}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>

      {/* The plan */}
      <div className="mt-8 min-w-0">
        <div className="label mb-1">The plan</div>
        {plan.moves.length > 0 ? (
          <ul className="divide-y divide-line">
            {plan.moves.map((m, i) => (
              <li key={`${m.from}-${m.to}-${i}`} className="flex items-baseline justify-between gap-3 py-2.5 text-[13px]">
                <span className="min-w-0 truncate">{moveLabel(m)}</span>
                <span className="tnum shrink-0 font-mono font-medium">{inr(m.amount)}</span>
              </li>
            ))}
          </ul>
        ) : remainingUnder <= PLAN_RULES.rebalanceFloor ? (
          <p className="py-2.5 text-[13px] text-ink-2">Already on target — nothing worth moving.</p>
        ) : null}
        {!allowSelling && remainingUnder > PLAN_RULES.rebalanceFloor && (
          <p className="mt-3 text-[12.5px] leading-relaxed text-muted">
            Fully closing the gap needs {inr(remainingUnder)} more new money — or allow switching.
          </p>
        )}
        {plan.moves.length > 0 && (
          <div className="mt-5">
            <Button type="button" variant="secondary" onClick={copyChecklist}>
              {copied ? "Copied" : "Copy as checklist"}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
