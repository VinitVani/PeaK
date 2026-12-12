"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Delta } from "./ui";

/**
 * The statement's running header: net worth is ambient on every gated page, one quiet
 * mono line under the masthead. Suppressed on Today, where the same figure IS the page.
 */
export function ContextStrip({
  total,
  change,
  changeText,
  changePct,
  asOf,
}: {
  total: string;
  change: number | null;
  changeText: string | null;
  changePct: string | null;
  asOf: string | null;
}) {
  const path = usePathname();
  if (path === "/") return null;
  return (
    <div className="mb-8 flex flex-wrap items-baseline gap-x-2.5 gap-y-1 border-b border-line pb-3 font-mono text-[11px] text-muted">
      <span className="label !text-[9.5px]">Net worth</span>
      <span className="text-ink font-medium text-[12.5px] tnum">{total}</span>
      {change !== null && changeText && (
        <span className="tnum">
          <Delta value={change} text={changeText} className="font-medium" />
          {changePct && <span className="ml-1.5 text-muted">({changePct})</span>}
        </span>
      )}
      {asOf && <span className="hidden sm:inline">· prices {asOf}</span>}
      <Link href="/" className="ml-auto text-accent hover:underline underline-offset-2 whitespace-nowrap">
        Today&apos;s briefing →
      </Link>
    </div>
  );
}
