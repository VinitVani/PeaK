"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { lockAction, signOutAction } from "@/lib/actions";
import type { PublicProfile } from "@/lib/profiles";
import { IconLock, IconSettings, Logo } from "./icons";
import { ProfileSwitcher } from "./profile-switcher";

/**
 * The publication masthead: PeaK's whole navigation chrome is one vault-green band
 * across the top — wordmark, section links with brass wayfinding, profile, account.
 * Dashboards have sidebars; statements have mastheads.
 */
const LINKS = [
  { href: "/", label: "Today" },
  { href: "/overview", label: "Overview" },
  { href: "/holdings", label: "Holdings" },
  { href: "/funds", label: "Funds" },
  { href: "/exposure", label: "Look-through" },
  { href: "/plan", label: "Plan" },
  { href: "/snapshots", label: "Monthly" },
  { href: "/review", label: "Review" },
] as const;

export function Masthead({ profiles, activeId, username, canLock }: { profiles: PublicProfile[]; activeId: string; username: string; canLock: boolean }) {
  const path = usePathname();
  const isActive = (href: string) => (href === "/" ? path === "/" : path.startsWith(href));

  return (
    <header className="sticky top-0 z-40 bg-side text-side-ink border-b border-side-line pt-[env(safe-area-inset-top)] relative overflow-hidden">
      <div className="contours contours-drift absolute inset-0 pointer-events-none" aria-hidden />
      <div className="relative mx-auto max-w-[1180px] px-4 sm:px-6">
        <div className="flex items-center h-14 gap-3">
          <Link href="/" className="flex items-center gap-2.5 shrink-0 mr-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-side-accent rounded-md">
            <Logo size={24} />
            <span className="font-display font-semibold text-[17px] tracking-[-0.01em] leading-none">PeaK</span>
          </Link>

          {/* Section links — desktop */}
          <nav className="hidden lg:flex items-center self-stretch" aria-label="Main">
            {LINKS.map(({ href, label }) => {
              const active = isActive(href);
              return (
                <Link
                  key={href}
                  href={href}
                  aria-current={active ? "page" : undefined}
                  className={`relative px-3 h-full inline-flex items-center text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-side-accent ${
                    active ? "text-side-ink font-medium" : "text-side-ink-2 hover:text-side-ink"
                  }`}
                >
                  {label}
                  {active && <span className="absolute left-3 right-3 bottom-0 h-[2px] bg-side-accent transition-all" aria-hidden />}
                </Link>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-2 min-w-0">
            <div className="w-40 sm:w-44 min-w-0">
              <ProfileSwitcher profiles={profiles} activeId={activeId} compact />
            </div>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent("peak:palette"))}
              aria-label="Open command palette"
              className="hidden sm:inline-flex items-center justify-center rounded-md border border-side-line px-2 h-9 font-mono text-[11px] text-side-ink-2 hover:text-side-ink hover:bg-white/5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-side-accent"
            >
              &#8984;K
            </button>
            <Link
              href="/settings"
              aria-label="Settings"
              aria-current={isActive("/settings") ? "page" : undefined}
              className={`hidden sm:inline-flex w-9 h-9 rounded-lg items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-side-accent ${
                isActive("/settings") ? "bg-white/[0.09] text-side-accent" : "text-side-ink-2 hover:text-side-ink hover:bg-white/5"
              }`}
            >
              <IconSettings />
            </Link>
            <AccountMenu username={username} canLock={canLock} />
          </div>
        </div>

        {/* Section links — phones and narrow windows */}
        <nav className="lg:hidden flex gap-1 pb-2 -mx-1 px-1 overflow-x-auto items-center" aria-label="Main">
          {[...LINKS, { href: "/settings", label: "Settings" } as const].map(({ href, label }) => {
            const active = isActive(href);
            return (
              <Link
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`relative px-3 py-1.5 rounded-md text-[13px] whitespace-nowrap ${active ? "bg-white/[0.09] text-side-ink font-medium" : "text-side-ink-2"}`}
              >
                {label}
              </Link>
            );
          })}
        </nav>
      </div>
    </header>
  );
}

/** Avatar button → menu: who's signed in, Lock, Sign out. */
function AccountMenu({ username, canLock }: { username: string; canLock: boolean }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      setOpen(false);
      triggerRef.current?.focus();
    }
  };

  return (
    <div ref={rootRef} className="relative" onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account: ${username}`}
        className="w-9 h-9 rounded-full bg-white/10 text-side-ink text-[12px] font-semibold uppercase flex items-center justify-center hover:bg-white/15 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-side-accent"
      >
        {username.slice(0, 1)}
      </button>
      {open && (
        <div
          role="menu"
          aria-label="Account"
          className="absolute right-0 top-full mt-2 w-52 rounded-xl bg-side border border-side-line py-1.5 text-[13px] z-50"
          style={{ boxShadow: "0 12px 32px rgba(0,0,0,0.45)" }}
        >
          <div className="px-3.5 py-2">
            <div className="font-mono text-[9px] uppercase tracking-[0.15em] text-side-ink-2">Signed in as</div>
            <div className="text-side-ink font-medium truncate mt-1">{username}</div>
          </div>
          <div className="my-1 border-t border-side-line" role="separator" />
          {canLock && (
            <form action={lockAction}>
              <button type="submit" role="menuitem" className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left text-side-ink-2 hover:bg-white/10 hover:text-side-ink focus:bg-white/10 focus:outline-none">
                <IconLock size={14} /> Lock profile
              </button>
            </form>
          )}
          <form action={signOutAction}>
            <button type="submit" role="menuitem" className="w-full flex items-center gap-2.5 px-3.5 py-2 text-left text-side-ink-2 hover:bg-white/10 hover:text-side-ink focus:bg-white/10 focus:outline-none">
              Sign out
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
