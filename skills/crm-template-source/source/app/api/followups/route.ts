import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { requestActor } from "@/lib/kylon/request-actor";
import { followups } from "@/lib/crm/entities";
import { upsertFollowup } from "@/lib/crm/followups";
import { collectionRoutes } from "@/lib/crm/routes";
import { errorResponse, toResponse } from "@/lib/crm/server";

export const dynamic = "force-dynamic";
export const { GET } = collectionRoutes(followups);

/** Upsert from the clock: { id, status, drafted_at, draft_ref, record_thread_ref } on a clock, or { deal_id, reason, due_at } to start one. */
export async function POST(request: Request) {
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const body = raw && typeof raw.data === "object" && raw.data ? (raw.data as Record<string, unknown>) : raw;
    if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "Body must be a JSON object" }, { status: 400 });
    const { followup, unchanged } = await upsertFollowup(body, requestActor(request).actorId);
    return Response.json({ ...toResponse(followups, followup), unchanged });
  } catch (error) {
    return errorResponse(error);
  }
}
