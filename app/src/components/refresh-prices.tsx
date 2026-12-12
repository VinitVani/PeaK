"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { IconRefresh } from "./icons";
import { Button } from "./ui";

const STALE_MS = 4 * 60 * 60 * 1000; // auto-refresh when prices haven't been tried for 4h

/**
 * "Refresh prices" button that POSTs /api/prices and re-renders the page.
 * Also fires once automatically on mount when the last attempt is missing or old.
 */
export function RefreshPrices({ profileId, lastAttemptAt, auto = true }: { profileId: string; lastAttemptAt: string | null; auto?: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const refresh = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(`/api/prices?profile=${encodeURIComponent(profileId)}`, { method: "POST" });
      if (r.status === 401) {
        router.refresh(); // UI-02: session ended or profile locked — the layout redirects / shows the PIN screen
        return;
      }
      if (r.status === 409) {
        setErr("Profile changed in another tab — reload the page"); // SEC-04
        return;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      router.refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Refresh failed");
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!auto) return;
    const stale = !lastAttemptAt || Date.now() - Date.parse(lastAttemptAt) > STALE_MS;
    if (!stale) return;
    // Scheduled (not called synchronously in the effect) so StrictMode's double
    // invoke cancels the first, and no state is set during the effect itself.
    const id = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(id);
    // Run once per mount; later changes come from our own refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <span className="inline-flex items-center gap-2">
      {err && (
        <span role="alert" className="text-[12px] text-bad">
          {err}
        </span>
      )}
      <Button type="button" variant="secondary" onClick={refresh} disabled={busy} title="Fetch latest prices">
        <IconRefresh className={busy ? "animate-spin" : ""} />
        {busy ? "Fetching…" : "Refresh prices"}
      </Button>
    </span>
  );
}
