"use client";

import { useActionState } from "react";
import { createProfileAction, type NewProfileState } from "@/lib/actions";
import { IconAlert, IconPlus } from "./icons";
import { Button, Field } from "./ui";

const initialState: NewProfileState = { error: null };

/** UI-10: errors are shown on the card and the typed name / demo choice are kept. */
export function NewProfileForm({ autoFocus = false }: { autoFocus?: boolean }) {
  const [state, action, pending] = useActionState(createProfileAction, initialState);
  return (
    <form action={action} className="space-y-4">
      <Field label="Name">
        <input name="name" required maxLength={80} pattern=".*\S.*" title="Enter a name (not just spaces)" defaultValue={state.name ?? ""} placeholder="e.g. My portfolio, Family, Parents" autoFocus={autoFocus} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="PIN">
          <input name="pin" type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="new-password" placeholder="4–6 digits" />
        </Field>
        <Field label="Confirm PIN">
          <input name="confirm" type="password" inputMode="numeric" pattern="[0-9]{4,6}" maxLength={6} autoComplete="new-password" />
        </Field>
      </div>
      <label className="flex items-start gap-2.5 text-[13px]">
        <input type="checkbox" name="demo" defaultChecked={state.demo ?? false} className="mt-0.5 accent-[var(--accent)]" />
        <span>
          <span className="font-medium">Demo profile</span>
          <span className="block text-[12px] text-muted">12 sample holdings, 8 months of history, no PIN. Leave PIN blank.</span>
        </span>
      </label>
      {state.error && (
        <p role="alert" className="flex items-start gap-2 text-[13px] text-bad bg-bad-bg rounded-lg px-3 py-2">
          <IconAlert className="mt-0.5 shrink-0" /> {state.error}
        </p>
      )}
      <Button type="submit" disabled={pending}>
        <IconPlus /> {pending ? "Creating…" : "Create and switch"}
      </Button>
    </form>
  );
}
