"use client";

import { Button } from "./ui";

/** A one-button form that runs a server action after a browser confirm(). */
export function DangerForm({
  action,
  confirmText,
  label,
  variant = "danger",
  className = "",
}: {
  action: () => Promise<void>;
  confirmText: string;
  label: string;
  variant?: "danger" | "secondary" | "ghost";
  className?: string;
}) {
  return (
    <form
      action={action}
      onSubmit={(e) => {
        if (!confirm(confirmText)) e.preventDefault();
      }}
      className={className}
    >
      <Button type="submit" variant={variant} className="h-8 px-2.5 text-[12.5px]">
        {label}
      </Button>
    </form>
  );
}
