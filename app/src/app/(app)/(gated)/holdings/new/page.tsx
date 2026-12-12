import type { Metadata } from "next";
import { Card, PageHeader } from "@/components/ui";
import { pageConn } from "@/lib/db";
import { HoldingForm } from "../holding-form";

export const metadata: Metadata = { title: "Add holding" };

export default async function NewHoldingPage() {
  const conn = await pageConn();
  if (!conn) return null;
  return (
    <>
      <PageHeader eyebrow="Holdings" title="Add holding" subtitle="One entry per account, fund, stock or scheme." />
      <Card className="max-w-4xl">
        <HoldingForm profileId={conn.profile.id} />
      </Card>
    </>
  );
}
