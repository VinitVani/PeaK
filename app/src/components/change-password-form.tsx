"use client";

import { useActionState } from "react";
import { changePasswordAction, type PasswordState } from "@/lib/actions";
import { IconAlert, IconCheck } from "./icons";
import { PasswordInput } from "./password-input";
import { Button, Field } from "./ui";

const initialState: PasswordState = { error: null };

/** SEC-14: change the owner password from inside the app. */
export function ChangePasswordForm() {
  const [state, action, pending] = useActionState(changePasswordAction, initialState);
  return (
    <form action={action} className="space-y-4">
      <Field label="Current password">
        <PasswordInput name="current" autoComplete="current-password" required />
      </Field>
      <Field label="New password" hint="At least 8 characters.">
        <PasswordInput name="next" autoComplete="new-password" required minLength={8} maxLength={256} />
      </Field>
      <Field label="Confirm new password">
        <PasswordInput name="confirm" autoComplete="new-password" required minLength={8} maxLength={256} />
      </Field>
      {state.error && (
        <p role="alert" className="flex items-start gap-2 text-[13px] text-bad bg-bad-bg rounded-lg px-3 py-2">
          <IconAlert className="mt-0.5 shrink-0" /> {state.error}
        </p>
      )}
      {state.ok && (
        <p role="status" className="flex items-center gap-2 text-[13px] text-good bg-good-bg rounded-lg px-3 py-2">
          <IconCheck /> Password changed. Other browsers have been signed out.
        </p>
      )}
      <Button type="submit" variant="secondary" disabled={pending}>
        {pending ? "Changing…" : "Change password"}
      </Button>
    </form>
  );
}
