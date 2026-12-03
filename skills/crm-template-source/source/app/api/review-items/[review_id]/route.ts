import { reviewItems } from "@/lib/crm/entities";
import { recordRoutes, reviewItemDelete, reviewItemGuard } from "@/lib/crm/routes";

export const dynamic = "force-dynamic";
export const { GET, PATCH } = recordRoutes(reviewItems, reviewItemGuard);
export const DELETE = reviewItemDelete;
