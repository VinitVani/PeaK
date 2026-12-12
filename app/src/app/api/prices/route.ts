import { NextResponse } from "next/server";
import { activeConn } from "@/lib/db";
import { accessDenied, forbidden, isCrossSite, profileMismatch } from "@/lib/http";
import { lastFetchedAt, readPriceCache, refreshAllPrices } from "@/lib/prices";

export const dynamic = "force-dynamic";

/** GET → cached prices. POST → fetch fresh prices for every linked holding, then return them. */
export async function GET(req: Request) {
  try {
    const { db, profile } = await activeConn();
    const mismatch = profileMismatch(req, profile.id);
    if (mismatch) return mismatch;
    const cache = await readPriceCache(db);
    return NextResponse.json({ prices: [...cache.values()], fetchedAt: lastFetchedAt(cache) });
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
    const prices = await refreshAllPrices(db);
    return NextResponse.json({ prices, fetchedAt: lastFetchedAt(prices) });
  } catch (e) {
    return accessDenied(e) ?? NextResponse.json({ error: "failed" }, { status: 500 });
  }
}
