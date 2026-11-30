import { unstable_noStore as noStore } from "next/cache";
import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { driveSummary } from "@/lib/crm/drive";
import { errorResponse } from "@/lib/crm/server";

export const dynamic = "force-dynamic";

/** Everything the self-driving dashboard shows, in one read. */
export async function GET(request: Request) {
  noStore();
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    return Response.json(await driveSummary());
  } catch (error) {
    return errorResponse(error);
  }
}
