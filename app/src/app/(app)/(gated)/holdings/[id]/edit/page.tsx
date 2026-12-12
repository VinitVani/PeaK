import { redirect } from "next/navigation";

/** Holdings come from Groww reports now and aren't edited by hand. */
export default async function Page({ params }: PageProps<"/holdings/[id]/edit">) {
  const { id } = await params;
  redirect(`/holdings/${encodeURIComponent(id)}`);
}
