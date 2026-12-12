"use client";

import { useState, type InputHTMLAttributes } from "react";
import { IconEye, IconEyeOff } from "./icons";

/** Password field with a show/hide toggle. Drop-in for `<input type="password">` inside a `Field`. */
export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const [shown, setShown] = useState(false);
  return (
    <div className="relative flex flex-col">
      <input {...props} type={shown ? "text" : "password"} style={{ paddingRight: 40, ...props.style }} />
      <button
        type="button"
        onClick={() => setShown((s) => !s)}
        aria-label={shown ? "Hide password" : "Show password"}
        aria-pressed={shown}
        className="absolute right-1 top-1/2 -translate-y-1/2 h-8 w-8 grid place-items-center rounded-md text-muted hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        {shown ? <IconEyeOff /> : <IconEye />}
      </button>
    </div>
  );
}
