import "server-only";

import { unstable_noStore as noStore } from "next/cache";
import { requestActor } from "@/lib/kylon/request-actor";
import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { type CrmEntitySpec } from "@/lib/crm/entities";
import {
  CrmError,
  createRecord,
  deleteRecord,
  errorResponse,
  getRow,
  listRecords,
  parseListControls,
  toListResponse,
  toResponse,
  updateRecord,
} from "@/lib/crm/server";

type Params = { params: Promise<Record<string, string>> };

/** Checks a generic create or update before it is written; throw a CrmError to refuse it. */
export type WriteGuard = (data: Record<string, unknown>, mode: "create" | "update") => void;

async function readData(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new CrmError("Body must be JSON", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new CrmError("Body must be a JSON object", 400);
  const data = "data" in body ? (body as { data: unknown }).data : body;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new CrmError("data must be an object", 400);
  return data as Record<string, unknown>;
}

export function collectionRoutes(spec: CrmEntitySpec, guard?: WriteGuard) {
  return {
    async GET(request: Request) {
      noStore();
      const denied = requireAuthenticatedAppCaller(request);
      if (denied) return denied;
      try {
        const result = await listRecords(spec, parseListControls(new URL(request.url).searchParams));
        return Response.json(toListResponse(spec, result), { headers: { "x-total-count": String(result.total) } });
      } catch (error) {
        return errorResponse(error);
      }
    },
    async POST(request: Request) {
      const denied = requireAuthenticatedAppCaller(request);
      if (denied) return denied;
      try {
        const data = await readData(request);
        guard?.(data, "create");
        const row = await createRecord(spec, data, requestActor(request).actorId);
        return Response.json(toResponse(spec, row), { status: 201 });
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}

export function recordRoutes(spec: CrmEntitySpec, guard?: WriteGuard) {
  const idOf = async (context: Params) => (await context.params)[spec.recordIdParam] ?? "";
  return {
    async GET(request: Request, context: Params) {
      noStore();
      const denied = requireAuthenticatedAppCaller(request);
      if (denied) return denied;
      try {
        const row = await getRow(spec, await idOf(context));
        if (!row) return Response.json({ error: `${spec.label} not found` }, { status: 404 });
        return Response.json(toResponse(spec, row));
      } catch (error) {
        return errorResponse(error);
      }
    },
    async PATCH(request: Request, context: Params) {
      const denied = requireAuthenticatedAppCaller(request);
      if (denied) return denied;
      try {
        const data = await readData(request);
        guard?.(data, "update");
        const row = await updateRecord(spec, await idOf(context), data, requestActor(request).actorId);
        return Response.json(toResponse(spec, row));
      } catch (error) {
        return errorResponse(error);
      }
    },
    async DELETE(request: Request, context: Params) {
      const denied = requireAuthenticatedAppCaller(request);
      if (denied) return denied;
      try {
        const id = await idOf(context);
        await deleteRecord(spec, id, requestActor(request).actorId);
        return Response.json({ entity_id: spec.id, record_id: id, deleted: true });
      } catch (error) {
        return errorResponse(error);
      }
    },
  };
}

/**
 * Review decisions teach learned rules, so they are made only through the resolve endpoints, which apply
 * the change and record who decided. The generic API may open items and edit their wording, nothing more:
 * an update that pointed an item at another record, field or value would have a person approve one change
 * and apply another.
 */
const REVIEW_EDITABLE = new Set(["title", "reason"]);

export const reviewItemGuard: WriteGuard = (data, mode) => {
  for (const key of ["resolved_by", "resolved_at", "rule", "change_group"]) {
    if (key in data) throw new CrmError(`${key} is set by Review, not through this endpoint`, 400);
  }
  if ("status" in data && (mode === "update" || data.status !== "open"))
    throw new CrmError("Resolve review items with POST /api/review-items/{review_id}/resolve", 400);
  if (mode === "update") {
    const locked = Object.keys(data).filter((key) => !REVIEW_EDITABLE.has(key));
    if (locked.length) throw new CrmError(`Only title and reason can be edited on a review item, not ${locked.join(", ")}`, 400);
  }
};

/** Review items are never deleted: a removed decision would drop out of the streak a learned rule counts. */
export function reviewItemDelete() {
  return Response.json(
    { error: "Review items are not deleted. Dismiss an open one in Review (Keep as is) instead." },
    { status: 405, headers: { Allow: "GET, PATCH" } },
  );
}
