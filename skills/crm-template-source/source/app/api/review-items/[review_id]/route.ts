import { reviewItems } from "@/lib/crm/entities";
import { recordRoutes, reviewItemGuard } from "@/lib/crm/routes";

export const dynamic = "force-dynamic";
export const { GET, PATCH, DELETE } = recordRoutes(reviewItems, reviewItemGuard);
