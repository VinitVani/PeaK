"use client";

import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { currentMonth, monthLabel } from "@/lib/format";
import { HOLDING_TYPE_LABELS, type HoldingType } from "@/lib/types";

export type PaletteHolding = { id: number; name: string; type: string };

type Group = "Pages" | "Holdings" | "Actions";

type Item = {
  id: string;
  group: Group;
  label: string;
  /** Extra text the query may match when the label doesn't. */
  keywords?: string;
  /** Mono hint on the row's right edge. */
  hint: string;
  href?: string;
  action?: "prices";
};

const PAGES: { label: string; href: string; keywords?: string }[] = [
  { label: "Today", href: "/", keywords: "home start daily" },
  { label: "Overview", href: "/overview", keywords: "dashboard charts net worth" },
  { label: "Holdings", href: "/holdings", keywords: "assets portfolio list" },
  { label: "Mutual funds", href: "/funds", keywords: "groww xirr tax engine funds" },
  { label: "Look-through", href: "/exposure", keywords: "exposure companies funds" },
  { label: "Plan", href: "/plan", keywords: "plan rebalance goal tax what-if projection" },
  { label: "Monthly updates", href: "/snapshots", keywords: "snapshots history months" },
  { label: "Review", href: "/review", keywords: "monthly review ai" },
  { label: "Settings", href: "/settings", keywords: "targets prices telegram" },
  { label: "Profiles", href: "/profiles", keywords: "switch manage accounts" },
];

const GROUP_ORDER: Group[] = ["Pages", "Holdings", "Actions"];

/**
 * Rank a query against a label: exact prefix > word-boundary prefix > substring
 * > subsequence. 0 = no match. Case-insensitive; hand-rolled, no dependency.
 */
function rank(q: string, label: string, keywords?: string): number {
  const l = label.toLowerCase();
  if (l.startsWith(q)) return 4;
  if (l.split(/[\s/&(–-]+/).some((w) => w.startsWith(q))) return 3;
  if (l.includes(q)) return 2;
  // Subsequence: every query character appears in order.
  let i = 0;
  for (const ch of l) if (ch === q[i]) i += 1;
  if (i >= q.length) return 1;
  if (keywords && keywords.toLowerCase().includes(q)) return 1;
  return 0;
}

function typeHint(type: string): string {
  return (HOLDING_TYPE_LABELS[type as HoldingType] ?? type).toLowerCase();
}

/**
 * ⌘K command palette: jump to a page or a holding's dossier, record the month,
 * refresh prices — all without leaving the keyboard. Mounted only on unlocked
 * gated pages; also opened by the masthead's ⌘K pill via the "peak:palette" event.
 */
export function CommandPalette({ holdings, profileId, latestMonth }: { holdings: PaletteHolding[]; profileId: string; latestMonth: string | null }) {
  const router = useRouter();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const prevFocus = useRef<HTMLElement | null>(null);

  const show = useCallback(() => {
    prevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery("");
    setSel(0);
    setErr(null);
    setOpen(true);
  }, []);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) prevFocus.current?.focus();
    prevFocus.current = null;
  }, []);

  // ⌘K / Ctrl+K anywhere (toggles), plus the masthead pill's custom event.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "k" || e.key === "K")) {
        if (open) {
          e.preventDefault();
          close(true);
          return;
        }
        const t = e.target instanceof HTMLElement ? e.target : null;
        const tag = t?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable) return;
        e.preventDefault();
        show();
      }
    };
    const onEvent = () => show();
    window.addEventListener("keydown", onKey);
    window.addEventListener("peak:palette", onEvent);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("peak:palette", onEvent);
    };
  }, [open, show, close]);

  // Close on navigation (route change while open) — adjust state during render,
  // not in an effect, per the React "you might not need an effect" pattern.
  const [prevPath, setPrevPath] = useState(path);
  if (path !== prevPath) {
    setPrevPath(path);
    if (open) setOpen(false);
  }

  // Focus the input on open; lock the page scroll while the dialog is up.
  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [open]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const month = currentMonth();
    const items: Item[] = [];
    for (const p of PAGES) items.push({ id: `page:${p.href}`, group: "Pages", label: p.label, keywords: p.keywords, hint: "↵", href: p.href });
    if (q) {
      for (const h of holdings) items.push({ id: `holding:${h.id}`, group: "Holdings", label: h.name, keywords: typeHint(h.type), hint: typeHint(h.type), href: `/holdings/${h.id}` });
      if (q.startsWith("edit")) {
        for (const h of holdings) items.push({ id: `edit:${h.id}`, group: "Holdings", label: `Edit ${h.name}`, hint: "edit", href: `/holdings/${h.id}/edit` });
      }
    }
    items.push({
      id: "action:record",
      group: "Actions",
      label: `${latestMonth === month ? "Update" : "Record"} ${monthLabel(month)}`,
      keywords: "record snapshot monthly update values",
      hint: "↵",
      href: `/snapshots/${month}`,
    });
    items.push({ id: "action:prices", group: "Actions", label: "Update prices now", keywords: "refresh fetch nav live", hint: busy ? "fetching…" : "run", action: "prices" });
    items.push({ id: "action:new-holding", group: "Actions", label: "New holding", keywords: "add create asset", hint: "↵", href: "/holdings/new" });

    if (!q) return items.filter((i) => i.group !== "Holdings");
    const scored = items.map((i) => ({ i, s: rank(q, i.label, i.keywords) })).filter((x) => x.s > 0);
    scored.sort((a, b) => b.s - a.s);
    const top = scored.slice(0, 9).map((x) => x.i);
    return GROUP_ORDER.flatMap((g) => top.filter((i) => i.group === g));
  }, [query, holdings, latestMonth, busy]);

  // Keep the selected row in view as the selection moves.
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelector(`#peak-opt-${sel}`)?.scrollIntoView({ block: "nearest" });
  }, [sel, open]);

  const refreshPrices = async () => {
    if (busy) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(`/api/prices?profile=${encodeURIComponent(profileId)}`, { method: "POST" });
      if (r.status === 401) {
        close(false); // session ended or profile locked — the layout takes over
        router.refresh();
        return;
      }
      if (r.status === 409) {
        setErr("Profile changed in another tab — reload the page");
        return;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      router.refresh();
      close(true);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Refresh failed");
    } finally {
      setBusy(false);
    }
  };

  const run = (item: Item) => {
    if (item.action === "prices") {
      void refreshPrices();
      return;
    }
    if (item.href) {
      close(false);
      router.push(item.href);
    }
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (visible.length) setSel((s) => (s + 1) % visible.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (visible.length) setSel((s) => (s - 1 + visible.length) % visible.length);
    } else if (e.key === "Home") {
      e.preventDefault();
      setSel(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setSel(Math.max(0, visible.length - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const item = visible[sel];
      if (item) run(item);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      e.preventDefault(); // the input is the dialog's only tab stop
    }
  };

  if (!open) return null;

  const activeId = visible[sel] ? `peak-opt-${sel}` : undefined;

  return (
    <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Command palette">
      <div className="absolute inset-0 bg-ink/30 backdrop-blur-[2px]" onMouseDown={() => close(true)} aria-hidden />
      <div className="relative mx-auto mt-[18vh] w-full max-w-[560px] px-4 sm:px-0">
        <div className="card overflow-hidden shadow-[var(--shadow-md)] rise">
          <div className="flex items-center h-12 px-4 border-b border-line">
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSel(0);
              }}
              onKeyDown={onInputKeyDown}
              placeholder="Where to?"
              role="combobox"
              aria-expanded="true"
              aria-controls="peak-palette-list"
              aria-activedescendant={activeId}
              aria-autocomplete="list"
              aria-label="Search pages, holdings and actions"
              autoComplete="off"
              spellCheck={false}
              className="w-full !h-12 !border-0 !rounded-none !bg-transparent !px-0 !shadow-none focus:!shadow-none text-[14px] placeholder:font-mono placeholder:text-[13px]"
            />
          </div>

          <div ref={listRef} id="peak-palette-list" role="listbox" aria-label="Results" className="max-h-[min(52vh,400px)] overflow-y-auto py-1.5">
            {visible.length === 0 && <div className="px-4 py-3 font-mono text-[12px] text-muted">No matches.</div>}
            {visible.map((item, i) => {
              const header = i === 0 || visible[i - 1].group !== item.group ? item.group : null;
              const selected = i === sel;
              return (
                <div key={item.id}>
                  {header && <div className="label px-4 pt-3 pb-1.5">{header}</div>}
                  <div
                    id={`peak-opt-${i}`}
                    role="option"
                    aria-selected={selected}
                    onMouseMove={() => setSel(i)}
                    onMouseDown={(e) => e.preventDefault()} // keep focus on the input
                    onClick={() => run(item)}
                    className={`flex items-center justify-between gap-3 h-10 px-4 cursor-pointer border-l-2 transition-colors ${
                      selected ? "bg-surface-2 border-accent" : "border-transparent"
                    }`}
                  >
                    <span className="min-w-0 truncate text-[13.5px] text-ink">{item.label}</span>
                    <span className="shrink-0 font-mono text-[10px] text-muted" aria-hidden>
                      {item.action === "prices" ? item.hint : selected ? "↵" : item.group === "Holdings" ? item.hint : ""}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {err && (
            <div role="alert" className="px-4 py-2 border-t border-line text-[11px] text-bad">
              {err}
            </div>
          )}
          <div className="flex items-center h-8 px-4 border-t border-line font-mono text-[10px] text-muted">
            {"↑↓ move · ↵ open · esc close"}
          </div>
        </div>
      </div>
    </div>
  );
}
