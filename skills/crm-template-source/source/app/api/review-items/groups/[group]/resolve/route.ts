import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { requestActor } from "@/lib/kylon/request-actor";
import { resolveGroup } from "@/lib/crm/deal-changes";
import { CrmError, errorResponse } from "@/lib/crm/server";

export const dynamic = "force-dynamic";

/** Apply all of a change group, apply only the picked items, or keep everything as is. */
export async function POST(request: Request, context: { params: Promise<{ group: string }> }) {
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    const { group } = await context.params;
    const body = (await request.json().catch(() => null)) as { decision?: unknown; item_ids?: unknown } | null;
    const decision = body?.decision;
    if (decision !== "apply" && decision !== "dismiss") throw new CrmError("decision must be apply or dismiss", 400);
    const pick = Array.isArray(body?.item_ids) ? body.item_ids.map(String) : null;
    return Response.json(await resolveGroup(group, decision, pick, requestActor(request).actorId));
  } catch (error) {
    return errorResponse(error);
  }
}
