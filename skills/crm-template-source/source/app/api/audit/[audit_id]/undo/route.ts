import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { requestActor } from "@/lib/kylon/request-actor";
import { undoAuditEntry } from "@/lib/crm/deal-changes";
import { CrmError, errorResponse } from "@/lib/crm/server";

export const dynamic = "force-dynamic";

/** Revert one deal change (automatic or approved). Undoing also drops the rule for that kind of change. */
export async function POST(request: Request, context: { params: Promise<{ audit_id: string }> }) {
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    const { audit_id } = await context.params;
    if (!/^\d+$/.test(audit_id)) throw new CrmError("Unknown change", 404);
    return Response.json(await undoAuditEntry(audit_id, requestActor(request).actorId));
  } catch (error) {
    return errorResponse(error);
  }
}
