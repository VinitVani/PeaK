"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

/**
 * Time scrub: hovering the daily chart publishes the point under the pointer so
 * the Today hero can travel to that date. Value and setter live in separate
 * contexts so publishers (the chart) don't re-render on every scrub change.
 */
export type Scrub = { date: string; total: number; index: number };

/** `undefined` = no provider above (scrub impossible); `null` = provider, not scrubbing. */
const ScrubValueContext = createContext<Scrub | null | undefined>(undefined);
const noop = () => {};
const ScrubSetContext = createContext<(scrub: Scrub | null) => void>(noop);

export function ScrubProvider({ children }: { children: ReactNode }) {
  const [scrub, setScrub] = useState<Scrub | null>(null);
  return (
    <ScrubSetContext.Provider value={setScrub}>
      <ScrubValueContext.Provider value={scrub}>{children}</ScrubValueContext.Provider>
    </ScrubSetContext.Provider>
  );
}

/** The point being scrubbed, or null. Safe outside a provider (always null there). */
export function useScrub(): Scrub | null {
  return useContext(ScrubValueContext) ?? null;
}

/** True only under a ScrubProvider — lets consumers reserve space for scrub-only UI. */
export function useScrubEnabled(): boolean {
  return useContext(ScrubValueContext) !== undefined;
}

/** Publish (or clear with null) the scrubbed point. Safe outside a provider (no-op). */
export function useSetScrub(): (scrub: Scrub | null) => void {
  return useContext(ScrubSetContext);
}
