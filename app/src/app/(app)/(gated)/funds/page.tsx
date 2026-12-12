import { redirect } from "next/navigation";

/** The Funds page was folded into Portfolio (Groww sync) and Plan (tax). Query parameters are kept so older links still land correctly. */
export default async function Page({ searchParams }: PageProps<"/funds">) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") params.set(key, value);
  }
  const query = params.toString();
  redirect(query ? `/portfolio?${query}` : "/portfolio");
}
