import type { ReactNode } from "react";
import { CommandPalette } from "@/components/command-palette";
import { ContextStrip } from "@/components/context-strip";
import { PinGate } from "@/components/pin-gate";
import { AccessError, hasPin, isUnlocked } from "@/lib/auth";
import { activeDb } from "@/lib/db";
import { applyLivePrices, dayMoveLabel } from "@/lib/finance";
import { inr, inrDelta, pctDelta, timeLabel, todayIst } from "@/lib/format";
import { lastFetchedAt, readPriceCache } from "@/lib/prices";
import { getActiveProfile } from "@/lib/profiles";
import { getPortfolio, listHoldings } from "@/lib/queries";

/**
 * Every page that shows portfolio data. A locked profile gets the PIN screen instead;
 * the pages themselves render nothing in that case (they call pageConn()).
 * Unlocked pages get the running header: net worth as ambient chrome (ContextStrip
 * hides itself on Today, where the figure is the page's own hero).
 */
export default async function GatedLayout({ children }: { children: ReactNode }) {
  const active = await getActiveProfile();
  if (!(await isUnlocked(active))) {
    // UI-08: keyed by profile, so an error from one profile's PIN screen doesn't carry over.
    return <PinGate key={active.id} profileName={active.name} mode={hasPin(active) ? "unlock" : "setup"} />;
  }

  // Layouts render in parallel with their parents, so a signed-out request can reach
  // this point before (app)/layout's redirect to /login wins the response. The chrome
  // is optional — on any access error, render bare children and let the redirect land.
  let p, holdings;
  try {
    p = await getPortfolio();
    holdings = await listHoldings();
  } catch (e) {
    if (e instanceof AccessError) return <>{children}</>;
    throw e;
  }
  let strip: ReactNode = null;
  if (p.latestMonth) {
    const db = await activeDb();
    const cache = await readPriceCache(db);
    const linkedIds = new Set(holdings.filter((h) => h.priceSource).map((h) => h.id));
    const live = applyLivePrices(p, cache, linkedIds);
    const total = live.covered > 0 ? live.total : p.totalValue;
    const fetchedAt = lastFetchedAt(cache);
    strip = (
      <ContextStrip
        total={inr(total)}
        change={live.dayChange}
        changeText={live.dayChange !== null ? inrDelta(live.dayChange) : null}
        changePct={live.dayChange !== null && live.dayChangePct !== null ? `${pctDelta(live.dayChangePct)} ${dayMoveLabel(live, todayIst())}` : null}
        asOf={fetchedAt ? timeLabel(fetchedAt) : null}
      />
    );
  }

  return (
    <>
      {strip}
      <CommandPalette holdings={holdings.map((h) => ({ id: h.id, name: h.name, type: h.type }))} profileId={active.id} latestMonth={p.latestMonth} />
      {children}
    </>
  );
}
