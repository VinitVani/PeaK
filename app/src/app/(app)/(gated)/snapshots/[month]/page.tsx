import { redirect } from "next/navigation";

/** Months are calculated from Groww reports now and aren't entered by hand. */
export default function Page() {
  redirect("/history");
}
