"use client";

import { useActionState } from "react";
import { setPinAction, unlockAction, type AuthState } from "@/lib/actions";
import { IconAlert, IconLock } from "./icons";
import { Button } from "./ui";

const initial: AuthState = { error: null };

const pinInput = (name: string, placeholder: string, autoFocus = false) => (
  <input
    name={name}
    type="password"
    inputMode="numeric"
    pattern="[0-9]{4,6}"
    minLength={4}
    maxLength={6}
    autoComplete="off"
    placeholder={placeholder}
    autoFocus={autoFocus}
    required
    className="w-full text-center text-[22px] tracking-[0.5em] h-12"
    aria-label={placeholder}
  />
);

/** Full-page lock screen: enter the profile's PIN, or create one the first time. */
export function PinGate({ profileName, mode }: { profileName: string; mode: "unlock" | "setup" }) {
  const [state, action, pending] = useActionState(mode === "unlock" ? unlockAction : setPinAction, initial);
  return (
    <div className="card max-w-sm mx-auto mt-10 sm:mt-20 p-7">
      <div className="mx-auto w-12 h-12 rounded-full bg-accent-bg text-accent flex items-center justify-center mb-4">
        <IconLock size={22} />
      </div>
      <h1 className="font-display text-[20px] font-semibold tracking-[-0.01em] text-center">{mode === "unlock" ? `Unlock ${profileName}` : `Set a PIN for ${profileName}`}</h1>
      <p className="text-[13px] text-ink-2 text-center mt-1.5 leading-relaxed">
        {mode === "unlock" ? "This profile is PIN-protected. Enter 4–6 digits." : "Every non-demo profile needs a 4–6 digit PIN. You'll be asked for it whenever you open this profile."}
      </p>
      <form action={action} className="mt-5 space-y-3">
        {pinInput("pin", mode === "unlock" ? "PIN" : "New PIN", true)}
        {mode === "setup" && pinInput("confirm", "Confirm PIN")}
        {state.error && (
          <p className="flex items-start gap-2 text-[13px] text-bad bg-bad-bg rounded-lg px-3 py-2">
            <IconAlert className="mt-0.5 shrink-0" /> {state.error}
          </p>
        )}
        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? "Checking…" : mode === "unlock" ? "Unlock" : "Save PIN and open"}
        </Button>
      </form>
      <p className="text-[12px] text-muted text-center mt-4">Switch to another profile from the top bar, or sign out.</p>
    </div>
  );
}
