import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { requestActor } from "@/lib/kylon/request-actor";
import { followups } from "@/lib/crm/entities";
import { followupAction } from "@/lib/crm/followups";
import { errorResponse, toResponse } from "@/lib/crm/server";

export const dynamic = "force-dynamic";

/** snooze { days }, stop (don't follow up), keep (keep chasing after two nudges) or lose (mark the deal lost). */
export async function POST(request: Request, context: { params: Promise<{ followup_id: string; action: string }> }) {
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    const { followup_id, action } = await context.params;
    const body = ((await request.json().catch(() => null)) as Record<string, unknown> | null) ?? {};
    const row = await followupAction(followup_id, action, body, requestActor(request).actorId);
    return Response.json(toResponse(followups, row));
  } catch (error) {
    return errorResponse(error);
  }
}
