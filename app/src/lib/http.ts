import { NextResponse } from "next/server";
import { AccessError } from "./auth";

/**
 * SEC-08: Next checks Origin for Server Actions but not for route handlers, and SameSite
 * ignores ports — so a page on another localhost port could POST here with our cookies.
 * Reject any state-changing request that isn't same-origin.
 */
export function isCrossSite(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return true;
  const origin = req.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).host !== req.headers.get("host");
    } catch {
      return true;
    }
  }
  return false;
}

export const forbidden = () => NextResponse.json({ error: "cross-site request refused" }, { status: 403 });

export function accessDenied(e: unknown) {
  return e instanceof AccessError ? NextResponse.json({ error: e.reason }, { status: 401 }) : null;
}

/** SEC-04: the client says which profile it's acting for; a mismatch means another tab switched. */
export function profileMismatch(req: Request, activeId: string) {
  const expected = new URL(req.url).searchParams.get("profile");
  return expected && expected !== activeId ? NextResponse.json({ error: "profile-changed" }, { status: 409 }) : null;
}
