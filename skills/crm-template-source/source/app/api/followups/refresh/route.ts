import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { refreshClocks } from "@/lib/crm/followups";
import { errorResponse } from "@/lib/crm/server";

export const dynamic = "force-dynamic";

/** One tick of the follow-up clock: settle and start clocks, return the ones due now. { dry_run: true } writes nothing. */
export async function POST(request: Request) {
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    const body = ((await request.json().catch(() => null)) as { dry_run?: unknown } | null) ?? {};
    return Response.json(await refreshClocks({ dryRun: body.dry_run === true }));
  } catch (error) {
    return errorResponse(error);
  }
}
