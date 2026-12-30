import { redirect } from "next/navigation";
import { queryRows } from "@/lib/db";

export const dynamic = "force-dynamic";

/** The self-driving board needs a running sync to say anything; until then Home shows what the CRM already holds. */
export default async function Page() {
  const syncing = await queryRows("SELECT 1 FROM crm_sync_sources WHERE status = 'syncing' LIMIT 1").catch(() => []);
  redirect(syncing.length ? "/drive" : "/home");
}
