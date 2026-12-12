import { redirect } from "next/navigation";

/** Holdings come from Groww reports now; there is nothing to add by hand. */
export default function Page() {
  redirect("/portfolio");
}
