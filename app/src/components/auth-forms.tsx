"use client";

import Link from "next/link";
import { useActionState } from "react";
import { requestResetAction, resetPasswordAction, signIn, signUp, type AuthState, type ResetState } from "@/lib/actions";
import { IconAlert } from "./icons";
import { PasswordInput } from "./password-input";
import { Button, Field } from "./ui";

const initial: AuthState = { error: null };

function ErrorLine({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p role="alert" className="flex items-start gap-2 text-[13px] text-bad bg-bad-bg rounded-lg px-3 py-2">
      <IconAlert className="mt-0.5 shrink-0" /> {error}
    </p>
  );
}

/** SEC-12: the username is never pre-filled from the account; UI-10: it's kept after a failed attempt. */
export function LoginForm() {
  const [state, action, pending] = useActionState(signIn, initial);
  return (
    <form action={action} className="space-y-4">
      <Field label="Username">
        <input name="username" defaultValue={state.username ?? ""} autoComplete="username" required autoFocus />
      </Field>
      <div className="space-y-1.5">
        <Field label="Password">
          <PasswordInput name="password" autoComplete="current-password" required maxLength={256} />
        </Field>
        <Link href="/forgot" className="inline-block text-[12px] text-accent hover:underline">
          Forgot password?
        </Link>
      </div>
      <ErrorLine error={state.error} />
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}

export function SignupForm() {
  const [state, action, pending] = useActionState(signUp, initial);
  return (
    <form action={action} className="space-y-4">
      <Field label="Username">
        <input name="username" defaultValue={state.username ?? ""} autoComplete="username" required minLength={2} maxLength={40} autoFocus />
      </Field>
      <Field label="Password" hint="At least 8 characters.">
        <PasswordInput name="password" autoComplete="new-password" required minLength={8} maxLength={256} />
      </Field>
      <Field label="Confirm password">
        <PasswordInput name="confirm" autoComplete="new-password" required minLength={8} maxLength={256} />
      </Field>
      <ErrorLine error={state.error} />
      <Button type="submit" className="w-full" disabled={pending}>
        {pending ? "Creating…" : "Create account"}
      </Button>
    </form>
  );
}

const resetInitial: ResetState = { error: null };

/** Step 1 writes a code to a file on this machine; step 2 trades it for a new password. */
export function ForgotPasswordForm({ resetFile }: { resetFile: string }) {
  const [requested, request, requesting] = useActionState(requestResetAction, resetInitial);
  const [state, reset, resetting] = useActionState(resetPasswordAction, resetInitial);

  if (!requested.sent) {
    return (
      <form action={request} className="space-y-4">
        <ErrorLine error={requested.error} />
        <Button type="submit" className="w-full" disabled={requesting}>
          {requesting ? "Creating code…" : "Create reset code"}
        </Button>
        <BackToSignIn />
      </form>
    );
  }

  return (
    <form action={reset} className="space-y-4">
      <p className="text-[13px] text-ink-2 bg-page rounded-lg px-3 py-2.5 leading-relaxed">
        Open <code className="text-ink break-all">{resetFile}</code> on this Mac (the code is also printed in the server terminal). It
        has your username and a code valid for 15 minutes.
      </p>
      <Field label="Reset code">
        <input name="code" autoComplete="one-time-code" placeholder="XXXX-XXXX" required autoFocus maxLength={16} className="uppercase" />
      </Field>
      <Field label="New password" hint="At least 8 characters.">
        <PasswordInput name="next" autoComplete="new-password" required minLength={8} maxLength={256} />
      </Field>
      <Field label="Confirm new password">
        <PasswordInput name="confirm" autoComplete="new-password" required minLength={8} maxLength={256} />
      </Field>
      <ErrorLine error={state.error} />
      <Button type="submit" className="w-full" disabled={resetting}>
        {resetting ? "Resetting…" : "Set new password"}
      </Button>
      <BackToSignIn />
    </form>
  );
}

function BackToSignIn() {
  return (
    <p className="text-center text-[12px]">
      <Link href="/login" className="text-accent hover:underline">
        Back to sign in
      </Link>
    </p>
  );
}
