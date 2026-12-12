"use client";

import { IconAlert } from "@/components/icons";
import { Button, LinkButton } from "@/components/ui";

/** Route-level error boundary for the signed-in area. Access errors get a clear path back in. */
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const access = ["no-session", "no-account", "locked"].includes(error.message);
  return (
    <div className="card max-w-lg mx-auto mt-16 p-8 text-center">
      <div className="mx-auto w-11 h-11 rounded-xl bg-bad-bg text-bad flex items-center justify-center mb-4">
        <IconAlert size={22} />
      </div>
      <h1 className="font-display text-[19px] font-semibold tracking-[-0.01em]">{access ? "Your session has ended" : "Something went wrong"}</h1>
      <p className="text-[13.5px] text-ink-2 mt-2 leading-relaxed">
        {access ? "Sign in again, or unlock the profile, to continue." : error.message || "An unexpected error occurred."}
      </p>
      <div className="mt-5 flex justify-center gap-2">
        {access ? <LinkButton href="/login">Sign in</LinkButton> : <Button onClick={reset}>Try again</Button>}
        <LinkButton href="/" variant="secondary">
          Home
        </LinkButton>
      </div>
    </div>
  );
}
