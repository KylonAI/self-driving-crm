import { unstable_noStore as noStore } from "next/cache";
import { requireAuthenticatedAppCaller } from "@/lib/kylon/app-auth";
import { queryRows, type DbRow } from "@/lib/db";
import { CrmError, errorResponse } from "@/lib/crm/server";
import { readSettings } from "@/lib/crm/settings";

export const dynamic = "force-dynamic";

const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "qq.com", "163.com", "126.com"]);

/**
 * What the deal reader needs before it reads a customer's message: the open deals for that email's person
 * (or their company, by work domain), with current values, and the pipeline's stages. No open deal means
 * the Automation skips the model call.
 */
export async function GET(request: Request) {
  noStore();
  const denied = requireAuthenticatedAppCaller(request);
  if (denied) return denied;
  try {
    const email = (new URL(request.url).searchParams.get("email") ?? "").trim().toLowerCase();
    if (!email.includes("@")) throw new CrmError("email is required", 400);
    const settings = await readSettings();
    const open = settings.deal_stages.filter((stage) => stage.kind === "open").map((stage) => stage.id);
    const domain = email.split("@").pop() ?? "";
    const person = (await queryRows<DbRow>("SELECT id, name, email, company_id FROM crm_people WHERE lower(email) = ?", [email]))[0] ?? null;
    const company = person?.company_id
      ? String(person.company_id)
      : FREE_MAIL.has(domain)
        ? null
        : (((await queryRows<DbRow>("SELECT id FROM crm_companies WHERE lower(domain) = ?", [domain]))[0]?.id as string | undefined) ?? null);
    const deals =
      person || company
        ? await queryRows<DbRow>(
            `SELECT d.id, d.name, d.stage, d.amount, to_char(d.close_date, 'YYYY-MM-DD') AS close_date, d.next_step,
                    to_char(d.next_step_date, 'YYYY-MM-DD') AS next_step_date, d.owner, c.name AS company
               FROM crm_deals d LEFT JOIN crm_companies c ON c.id = d.company_id
              WHERE (d.stage IS NULL OR d.stage = ANY(?::text[])) AND (d.person_id = ? OR d.company_id = ?)
              ORDER BY d.updated_at DESC LIMIT 5`,
            [open as unknown as string, (person?.id as string | undefined) ?? null, company],
          )
        : [];
    return Response.json({
      person: person ? { id: String(person.id), name: String(person.name), email: String(person.email ?? email) } : null,
      deals: deals.map((row) => ({
        id: String(row.id),
        name: String(row.name),
        company: (row.company as string | null) ?? null,
        stage: (row.stage as string | null) ?? null,
        amount: row.amount == null ? null : Number(row.amount),
        close_date: (row.close_date as string | null) ?? null,
        next_step: (row.next_step as string | null) ?? null,
        next_step_date: (row.next_step_date as string | null) ?? null,
        owner: (row.owner as string | null) ?? null,
      })),
      stages: settings.deal_stages,
      time_zone: settings.time_zone,
    });
  } catch (error) {
    return errorResponse(error);
  }
}
