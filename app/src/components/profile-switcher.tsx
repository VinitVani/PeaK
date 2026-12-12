"use client";

import Link from "next/link";
import { useEffect, useRef, useState, useTransition, type KeyboardEvent } from "react";
import { switchProfile } from "@/lib/actions";
import { IconCheck, IconPlus, IconSettings } from "./icons";

export type ProfileOption = { id: string; name: string };

const ITEM_SELECTOR = '[role="menuitemradio"],[role="menuitem"]';

/**
 * Sidebar menu: pick the active profile, or jump to create / manage.
 * UI-16: fully keyboard operable — arrows, Home/End, Escape, and focus returns to the trigger.
 */
export function ProfileSwitcher({ profiles, activeId, compact = false }: { profiles: ProfileOption[]; activeId: string; compact?: boolean }) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const active = profiles.find((p) => p.id === activeId) ?? profiles[0];

  const menuItems = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);

  useEffect(() => {
    if (!open) return;
    // Focus the checked profile when the menu opens.
    const raf = requestAnimationFrame(() => {
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
      (items.find((el) => el.getAttribute("aria-checked") === "true") ?? items[0])?.focus();
    });
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("mousedown", onDoc);
    };
  }, [open]);

  const close = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };

  const onMenuKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = menuItems();
    const idx = items.indexOf(document.activeElement as HTMLElement);
    const focusAt = (i: number) => items[(i + items.length) % items.length]?.focus();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusAt(idx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusAt(idx - 1);
    } else if (e.key === "Home") {
      e.preventDefault();
      focusAt(0);
    } else if (e.key === "End") {
      e.preventDefault();
      focusAt(items.length - 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      close(false);
    }
  };

  // Invoke the server action directly (it sets the cookie and redirects) rather than
  // through a <form>: closing the menu on click would unmount the form before submit.
  const choose = (id: string) => {
    if (id === activeId) {
      close(true);
      return;
    }
    startTransition(async () => {
      await switchProfile(id);
      setOpen(false);
    });
  };

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Profile: ${active.name}. Change profile`}
        disabled={pending}
        className={`w-full flex items-center gap-2.5 rounded-lg border border-side-line bg-side-2 hover:bg-white/10 transition-colors text-left disabled:opacity-60 ${compact ? "px-2.5 h-9" : "px-3 h-11"}`}
      >
        <span className="w-6 h-6 rounded-md bg-side-accent/15 text-side-accent text-[11px] font-bold flex items-center justify-center shrink-0 uppercase" aria-hidden>
          {active.name.slice(0, 1)}
        </span>
        <span className="min-w-0 flex-1">
          {!compact && <span className="block font-mono text-[9px] uppercase tracking-[0.15em] text-side-ink-2 leading-none">Profile</span>}
          <span className={`block truncate text-side-ink font-medium ${compact ? "text-[13px]" : "text-[13px] mt-1 leading-none"}`}>{pending ? "Switching…" : active.name}</span>
        </span>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-side-ink-2 shrink-0" aria-hidden>
          <path d="m7 15 5 5 5-5M7 9l5-5 5 5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>

      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="Profiles"
          onKeyDown={onMenuKeyDown}
          className="absolute z-30 left-0 right-0 mt-1.5 rounded-lg bg-side border border-side-line py-1 text-[13px]"
          style={{ boxShadow: "0 12px 32px rgba(0,0,0,0.45)" }}
        >
          {profiles.map((p) => (
            <button
              key={p.id}
              type="button"
              role="menuitemradio"
              aria-checked={p.id === activeId}
              disabled={pending}
              onClick={() => choose(p.id)}
              className={`w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-white/10 focus:bg-white/10 focus:outline-none disabled:opacity-60 ${p.id === activeId ? "text-side-ink font-medium" : "text-side-ink-2"}`}
            >
              <span className="w-4 flex justify-center">{p.id === activeId && <IconCheck size={14} className="text-side-accent" />}</span>
              <span className="truncate">{p.name}</span>
            </button>
          ))}
          <div className="my-1 border-t border-side-line" role="separator" />
          <Link role="menuitem" href="/profiles?new=1" onClick={() => setOpen(false)} className="flex items-center gap-2 px-3 py-2 text-side-ink-2 hover:bg-white/10 hover:text-side-ink focus:bg-white/10 focus:outline-none">
            <span className="w-4 flex justify-center">
              <IconPlus size={14} />
            </span>
            New profile
          </Link>
          <Link role="menuitem" href="/profiles" onClick={() => setOpen(false)} className="flex items-center gap-2 px-3 py-2 text-side-ink-2 hover:bg-white/10 hover:text-side-ink focus:bg-white/10 focus:outline-none">
            <span className="w-4 flex justify-center">
              <IconSettings size={14} />
            </span>
            Manage profiles
          </Link>
        </div>
      )}
    </div>
  );
}
