import { NextResponse } from "next/server";
import { backfillHistory, captureToday, dailyRowCount, hasRowsToday } from "@/lib/daily";
import { activeConn } from "@/lib/db";
import { accessDenied, forbidden, isCrossSite, profileMismatch } from "@/lib/http";
import { refreshMarket } from "@/lib/market";
import { refreshAllPrices } from "@/lib/prices";

export const dynamic = "force-dynamic";

/** GET → ledger status. POST {action: "capture" | "backfill"} → run it for the active profile. */
export async function GET(req: Request) {
  try {
    const { db, profile } = await activeConn();
    const mismatch = profileMismatch(req, profile.id);
    if (mismatch) return mismatch;
    return NextResponse.json({ rows: dailyRowCount(db), capturedToday: hasRowsToday(db) });
  } catch (e) {
    return accessDenied(e) ?? NextResponse.json({ error: "failed" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  if (isCrossSite(req)) return forbidden(); // SEC-08
  try {
    const { db, profile } = await activeConn();
    const mismatch = profileMismatch(req, profile.id); // SEC-04
    if (mismatch) return mismatch;
    let action = "capture";
    try {
      action = ((await req.json()) as { action?: string }).action ?? "capture";
    } catch {
      /* no body */
    }
    if (action === "backfill") {
      const r = await backfillHistory(db);
      return NextResponse.json({ ok: true, ...r });
    }
    await refreshAllPrices(db);
    try {
      await refreshMarket(db);
    } catch {
      /* market tiles are optional */
    }
    const r = await captureToday(db);
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return accessDenied(e) ?? NextResponse.json({ error: "failed" }, { status: 500 });
  }
}
