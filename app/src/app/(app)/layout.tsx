import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { Masthead } from "@/components/masthead";
import { hasAccount, hasPin, isUnlocked, readSession, requiresPin } from "@/lib/auth";
import { getActiveProfile, listProfiles, toPublicProfile } from "@/lib/profiles";

/**
 * The signed-in shell: account must exist → session must be valid. Unlock checks live in
 * the nested (gated) layout, so the Profiles page stays reachable while a profile is locked.
 * Chrome is a single masthead band; content flows below as one document column.
 */
export default async function AppLayout({ children }: { children: ReactNode }) {
  if (!hasAccount()) redirect("/signup");
  const session = await readSession();
  if (!session) redirect("/login");

  // SEC-01: only id / name / isDemo ever reach client components — never PIN hashes.
  const profiles = listProfiles().map(toPublicProfile);
  const active = await getActiveProfile();
  const canLock = requiresPin(active) && hasPin(active) && (await isUnlocked(active));

  return (
    <div className="min-h-full flex flex-col">
      <Masthead profiles={profiles} activeId={active.id} username={session.username} canLock={canLock} />
      <main className="w-full max-w-[1120px] mx-auto px-5 sm:px-8 py-7 lg:py-10 rise flex-1 min-w-0">{children}</main>
    </div>
  );
}
