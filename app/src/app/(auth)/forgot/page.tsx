import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ForgotPasswordForm } from "@/components/auth-forms";
import { RESET_FILE, hasAccount, readSession } from "@/lib/auth";

export const metadata: Metadata = { title: "Reset password" };

export default async function ForgotPasswordPage() {
  if (!hasAccount()) redirect("/signup");
  if (await readSession()) redirect("/");
  return (
    <>
      <h1 className="font-display text-[21px] font-semibold tracking-[-0.01em]">Reset your password</h1>
      <p className="text-[13px] text-ink-2 mt-1 mb-5">
        PeaK can&apos;t email you, so it proves it&apos;s you by writing a one-time code to a file on this Mac. Your portfolios and
        profile PINs aren&apos;t changed.
      </p>
      <ForgotPasswordForm resetFile={RESET_FILE} />
    </>
  );
}
