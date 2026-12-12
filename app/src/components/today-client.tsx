"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { checkInAction } from "@/lib/actions";
import { IconRefresh } from "./icons";
import { Button } from "./ui";

const postDaily = (profileId: string, action: "backfill" | "capture") =>
  fetch(`/api/daily?profile=${encodeURIComponent(profileId)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action }),
  });

/**
 * Keeps the Today page alive without a server job: records the daily check-in, builds
 * history on first visit, and captures today's values when they're missing or old.
 */
export function TodayBootstrap({ profileId, needsBackfill, needsCapture, checkedIn }: { profileId: string; needsBackfill: boolean; needsCapture: boolean; checkedIn: boolean }) {
  const router = useRouter();
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      if (!checkedIn) void checkInAction(profileId);
      if (!needsBackfill && !needsCapture) return;
      try {
        if (needsBackfill) {
          setStatus("Building your 90-day history from price data…");
          const r = await postDaily(profileId, "backfill");
          if (r.status === 401 || r.status === 409) return; // UI-02 / SEC-04: refresh below re-renders the right state
        }
        setStatus("Fetching today's prices…");
        await postDaily(profileId, "capture");
      } finally {
        if (!cancelled) {
          setStatus(null);
          router.refresh();
        }
      }
    };
    const id = setTimeout(() => void run(), 0);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
    // Once per mount; the server re-renders with fresh props after router.refresh().
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!status) return null;
  return (
    <div role="status" className="mb-5 flex items-center gap-2.5 rounded-xl border border-line bg-accent-bg/50 px-4 py-3 text-[13px]">
      <IconRefresh className="animate-spin text-accent" />
      {status}
    </div>
  );
}

export function CaptureNowButton({ profileId }: { profileId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <span className="inline-flex items-center gap-2">
      {err && (
        <span role="alert" className="text-[12px] text-bad">
          {err}
        </span>
      )}
      <Button
        type="button"
        variant="secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            const r = await postDaily(profileId, "capture");
            if (r.status === 409) setErr("Profile changed in another tab — reload the page");
            else if (!r.ok && r.status !== 401) setErr(`Update failed (HTTP ${r.status})`);
            router.refresh();
          } catch {
            setErr("Update failed — check your connection");
          } finally {
            setBusy(false);
          }
        }}
      >
        <IconRefresh className={busy ? "animate-spin" : ""} />
        {busy ? "Updating…" : "Update now"}
      </Button>
    </span>
  );
}
