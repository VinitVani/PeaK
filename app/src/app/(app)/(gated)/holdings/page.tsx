import { redirect } from "next/navigation";

/** The holdings list is part of Portfolio. Query parameters are kept so older links still land correctly. */
export default async function Page({ searchParams }: PageProps<"/holdings">) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) {
    if (typeof value === "string") params.set(key, value);
  }
  const query = params.toString();
  redirect(query ? `/portfolio?${query}` : "/portfolio");
}
