import { NextResponse } from "next/server";
import { readSession } from "@/lib/auth";
import { searchMf, searchYahoo } from "@/lib/prices";

export const dynamic = "force-dynamic";

/** GET /api/search?kind=mf|stock&q=... → { results: [{ symbol, name, meta }] } */
export async function GET(request: Request) {
  if (!(await readSession())) return NextResponse.json({ results: [], error: "Sign in required" }, { status: 401 });
  const url = new URL(request.url);
  const q = (url.searchParams.get("q") ?? "").trim().slice(0, 80);
  const kind = url.searchParams.get("kind");
  if (q.length < 2) return NextResponse.json({ results: [] });
  try {
    const results = kind === "mf" ? await searchMf(q) : await searchYahoo(q);
    return NextResponse.json({ results });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Search failed";
    const friendly = msg.startsWith("HTTP 429") ? "Yahoo is rate-limiting — pause a moment and type again" : "Search is unavailable right now — try again shortly";
    return NextResponse.json({ results: [], error: friendly }, { status: 502 });
  }
}
