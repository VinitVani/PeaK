import { redirect } from "next/navigation";

/** Monthly updates are part of History. Query parameters are kept so older links still land correctly. */
export default async function Page({ searchParams }: PageProps<"/snapshots">) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") params.set(key, value);
  }
  const query = params.toString();
  redirect(query ? `/history?${query}` : "/history");
}
