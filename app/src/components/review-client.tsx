"use client";

import { useActionState } from "react";
import { generateReviewAction, type ReviewState } from "@/lib/actions";
import { IconAlert, IconSparkles } from "./icons";
import { Button } from "./ui";

/** Runs the local model. Slow by nature, so it says so while it works and shows errors inline. */
export function GenerateReviewButton({ profileId, model, hasReview }: { profileId: string; model: string; hasReview: boolean }) {
  const [state, action, pending] = useActionState<ReviewState, FormData>(generateReviewAction, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-3">
      <input type="hidden" name="profileId" value={profileId} />
      <Button type="submit" disabled={pending}>
        <IconSparkles className={pending ? "animate-pulse" : ""} />
        {pending ? "Thinking locally…" : hasReview ? "Write it again" : "Write this month's review"}
      </Button>
      {pending && (
        <span role="status" className="text-[12.5px] text-muted">
          {model} is running on this Mac — usually one to four minutes, longer the first time while the model loads.
        </span>
      )}
      {state.error && !pending && (
        <span role="alert" className="inline-flex items-center gap-1.5 text-[12.5px] text-bad">
          <IconAlert size={14} /> {state.error}
        </span>
      )}
    </form>
  );
}
