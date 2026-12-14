"use client";

import { useState } from "react";
import { useFormStatus } from "react-dom";
import { uploadGrowwAction } from "@/lib/actions";
import { Button } from "@/components/ui";

function Submit({ ready }: { ready: boolean }) {
  const { pending } = useFormStatus();
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button type="submit" disabled={pending || !ready}>
        {pending ? "Checking your reports…" : "Upload and preview"}
      </Button>
      {pending && (
        <span role="status" className="text-[12.5px] text-muted">
          Reading the files and fetching prices. This can take a minute.
        </span>
      )}
    </div>
  );
}

/** Picks the Groww report files and sends them to the engine, which checks them before using them. */
export function GrowwUploadForm({ profileId }: { profileId: string }) {
  const [names, setNames] = useState<string[]>([]);
  return (
    <form action={uploadGrowwAction} className="space-y-3">
      <input type="hidden" name="profileId" value={profileId} />
      <label className="block">
        <span className="label mb-1.5 block">Groww reports (.xlsx)</span>
        <input
          type="file"
          name="reports"
          multiple
          required
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(e) => setNames(Array.from(e.target.files ?? [], (f) => f.name))}
          className="block w-full max-w-xl text-[13px] text-ink-2 file:mr-3 file:rounded-md file:border file:border-line file:bg-transparent file:px-3 file:py-1.5 file:text-[13px] file:font-medium file:text-ink hover:file:bg-line/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-md"
        />
      </label>
      {names.length > 0 && (
        <p className="text-[12.5px] text-muted">
          {names.length} file{names.length === 1 ? "" : "s"} chosen: {names.join(", ")}
        </p>
      )}
      <Submit ready={names.length > 0} />
    </form>
  );
}
