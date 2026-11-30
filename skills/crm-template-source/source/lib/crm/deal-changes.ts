import "server-only";

import { executeQuery, queryRows, type DbRow } from "@/lib/db";
import { deals, people, reviewItems } from "@/lib/crm/entities";
import { ruleState } from "@/lib/crm/rules";
import { type AuditMeta, CrmError, audit, createRecord, deleteRecord, getRow, newId, updateRecord } from "@/lib/crm/server";
import { readSettings } from "@/lib/crm/settings";
import { CHANNELS, type Channel, DEAL_CHANGE_FIELDS, type DealChangeField, alwaysAsks, changeKind, fieldLabel, ruleKindFor } from "@/lib/crm/self-driving-core";

/**
 * Deal changes proposed from what customers say (email, call recaps, bookings). Each change is applied
 * only when a learned rule covers its kind; the rest of the set becomes one grouped Review item.
 * Every applied change writes an audit row with its quote, so the deal page can show why it moved
 * and undo it.
 */

type Input = Record<string, unknown>;

export interface ProposedChange {
  field: DealChangeField;
  to: string | null;
  /** For a new contact: name, email, title. */
  contact?: { name: string; email: string | null; title: string | null };
  quote: string | null;
}

export interface DealChangeSet {
  deal_id: string | null;
  channel: Channel;
  quote: string | null;
  source_url: string | null;
  changes: ProposedChange[];
}

export interface DealChangeOutcome {
  deal_id: string;
  applied: Array<{ field: string; to: string | null; rule: string }>;
  review_group: string | null;
  review_items: string[];
  skipped: Array<{ field: string; why: string }>;
}

const text = (value: unknown, max = 500) => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);

/** Reads deal_changes from an intake body; throws a 400 on anything malformed. */
export function parseDealChanges(raw: unknown, fallbackChannel: unknown): DealChangeSet | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new CrmError("deal_changes must be an object", 400);
  const body = raw as Input;
  const channelRaw = body.channel ?? fallbackChannel ?? "other";
  if (!CHANNELS.includes(channelRaw as Channel)) throw new CrmError(`deal_changes.channel must be one of ${CHANNELS.join(", ")}`, 400);
  if (!Array.isArray(body.changes)) throw new CrmError("deal_changes.changes must be a list", 400);
  const changes: ProposedChange[] = body.changes.slice(0, 12).map((item, index) => {
    if (!item || typeof item !== "object") throw new CrmError(`deal_changes.changes[${index}] must be an object`, 400);
    const change = item as Input;
    const field = change.field as DealChangeField;
    if (!DEAL_CHANGE_FIELDS.includes(field)) throw new CrmError(`deal_changes.changes[${index}].field must be one of ${DEAL_CHANGE_FIELDS.join(", ")}`, 400);
    const quote = text(change.quote);
    if (field === "contact") {
      const name = text(change.name, 200);
      if (!name) throw new CrmError(`deal_changes.changes[${index}] needs a name for the new contact`, 400);
      const email = text(change.email, 200)?.toLowerCase() ?? null;
      return { field, to: name, contact: { name, email, title: text(change.title, 120) }, quote };
    }
    const to = change.to === undefined || change.to === null || change.to === "" ? null : String(change.to).trim();
    return { field, to, quote };
  });
  return {
    deal_id: text(body.deal_id, 80),
    channel: channelRaw as Channel,
    quote: text(body.quote),
    source_url: text(body.source_url, 1000),
    changes,
  };
}

/** The intake's old deal shape (stage, amount, next step on a matched deal) as a change set. */
export function legacyChangeSet(dealIn: Input, channel: unknown): DealChangeSet | null {
  const changes: ProposedChange[] = [];
  for (const field of ["stage", "amount", "next_step", "next_step_date", "close_date", "owner"] as const) {
    if (dealIn[field] === undefined) continue;
    const value = dealIn[field];
    changes.push({ field, to: value === null || value === "" ? null : String(value), quote: null });
  }
  if (!changes.length) return null;
  return { deal_id: null, channel: CHANNELS.includes(channel as Channel) ? (channel as Channel) : "other", quote: null, source_url: null, changes };
}

function sameValue(field: DealChangeField, current: unknown, next: string | null) {
  if (current === null || current === undefined || current === "") return next === null;
  if (next === null) return false;
  if (field === "amount") return Number(current) === Number(next);
  return String(current).trim().toLowerCase() === next.trim().toLowerCase();
}

function validate(field: DealChangeField, to: string | null, stageIds: string[]): string | null {
  if (to === null) return field === "stage" ? "A deal needs a stage." : null;
  if (field === "stage" && !stageIds.includes(to)) return `"${to}" is not one of this CRM's stages.`;
  if ((field === "close_date" || field === "next_step_date") && !/^\d{4}-\d{2}-\d{2}$/.test(to)) return "Dates are YYYY-MM-DD.";
  if (field === "amount" && !Number.isFinite(Number(to))) return "Amount must be a number.";
  return null;
}

/** A contact already in the CRM: by email when there is one, else by name at the same company. */
async function knownContact(contact: { name: string; email: string | null }, companyId: string | null): Promise<string | null> {
  const rows = contact.email
    ? await queryRows<DbRow>("SELECT id FROM crm_people WHERE lower(email) = ? LIMIT 1", [contact.email])
    : await queryRows<DbRow>("SELECT id FROM crm_people WHERE lower(name) = lower(?) AND company_id IS NOT DISTINCT FROM ? LIMIT 1", [contact.name, companyId]);
  return rows[0] ? String(rows[0].id) : null;
}

/** Apply one change to the deal, as a rule or as a person's approval, with its evidence in the audit log. */
async function applyChange(dealId: string, change: ProposedChange, actor: string | null, meta: AuditMeta) {
  const deal = await getRow(deals, dealId);
  if (!deal) throw new CrmError("Deal not found", 404);
  if (change.field === "contact" && change.contact) {
    const existingId = await knownContact(change.contact, (deal.company_id as string | null) ?? null);
    const personId = existingId
      ? existingId
      : String(
          (
            await createRecord(
              people,
              {
                name: change.contact.name,
                ...(change.contact.email ? { email: change.contact.email } : {}),
                ...(change.contact.title ? { title: change.contact.title } : {}),
                ...(deal.company_id ? { company_id: deal.company_id } : {}),
                source: meta.source ?? "Deal reader",
              },
              actor,
              meta,
            )
          ).id,
        );
    const label = change.contact.title ? `${change.contact.name}, ${change.contact.title}` : change.contact.name;
    await audit("deals", dealId, "update", actor, { contact: { from: null, to: label, person_id: personId, created: !existingId } }, meta);
    if (!deal.person_id) await executeQuery("UPDATE crm_deals SET person_id = ?, updated_at = now() WHERE id = ?", [personId, dealId]);
    return;
  }
  await updateRecord(deals, dealId, { [change.field]: change.to }, actor, meta);
}

async function openStageIds() {
  const settings = await readSettings();
  return {
    stageIds: settings.deal_stages.map((stage) => stage.id),
    lost: settings.deal_stages.filter((stage) => stage.kind === "lost").map((stage) => stage.id),
  };
}

/**
 * Sort a change set: changes a learned rule covers are applied now; the others become one Review group.
 * Already-true and already-proposed changes are skipped, so retries add nothing.
 */
export async function proposeDealChanges(dealId: string, set: DealChangeSet, source: string, actor: string | null): Promise<DealChangeOutcome> {
  const deal = await getRow(deals, dealId);
  if (!deal) throw new CrmError("deal_changes points at a deal that does not exist", 400);
  const { stageIds, lost } = await openStageIds();
  const group = newId("cg");
  const outcome: DealChangeOutcome = { deal_id: dealId, applied: [], review_group: null, review_items: [], skipped: [] };
  const company = deal.company_id__label ? ` · ${String(deal.company_id__label)}` : "";
  for (const change of set.changes) {
    const quote = change.quote ?? set.quote;
    if (change.field !== "contact") {
      const invalid = validate(change.field, change.to, stageIds);
      if (invalid) {
        outcome.skipped.push({ field: change.field, why: invalid });
        continue;
      }
      if (sameValue(change.field, deal[change.field], change.to)) {
        outcome.skipped.push({ field: change.field, why: "Already the current value." });
        continue;
      }
    } else if (change.contact) {
      const companyId = (deal.company_id as string | null) ?? null;
      const known = change.contact.email
        ? await queryRows<DbRow>("SELECT id FROM crm_people WHERE lower(email) = ? AND company_id IS NOT DISTINCT FROM ?", [change.contact.email, companyId])
        : await queryRows<DbRow>("SELECT id FROM crm_people WHERE lower(name) = lower(?) AND company_id IS NOT DISTINCT FROM ?", [change.contact.name, companyId]);
      if (known.length) {
        outcome.skipped.push({ field: "contact", why: "Already a contact at this company." });
        continue;
      }
    }
    const proposed = change.field === "contact" ? JSON.stringify(change.contact) : change.to;
    const pending = await queryRows<DbRow>(
      "SELECT id FROM crm_review_items WHERE status = 'open' AND entity = 'deals' AND record_id = ? AND field = ? AND proposed_value IS NOT DISTINCT FROM ?",
      [dealId, change.field, proposed],
    );
    if (pending.length) {
      outcome.skipped.push({ field: change.field, why: "Already waiting in Review." });
      continue;
    }
    const kind = changeKind(change.field, set.channel);
    const asks = alwaysAsks(change.field, change.to, lost);
    // Always-ask changes carry no rule kind, so they neither teach nor break a rule.
    const ruleKind = ruleKindFor(change.field, change.to, set.channel, lost);
    const state = ruleKind ? await ruleState(ruleKind) : null;
    const meta: AuditMeta = { quote, rule: ruleKind, source, sourceUrl: set.source_url, changeGroup: group };
    if (ruleKind && state?.covered) {
      await applyChange(dealId, change, actor, { ...meta, actorKind: "rule" });
      outcome.applied.push({ field: change.field, to: change.to, rule: ruleKind });
      continue;
    }
    const from = change.field === "contact" ? null : deal[change.field];
    const review = await createRecord(
      reviewItems,
      {
        title: `${String(deal.name)}${company}`,
        kind: "deal_update",
        status: "open",
        entity: "deals",
        record_id: dealId,
        field: change.field,
        proposed_value: proposed,
        from_value: from === null || from === undefined ? null : String(from),
        reason: asks ?? `No rule covers "${kind}" yet (approved ${state?.approved ?? 0} of 3 in a row).`,
        source,
        quote,
        source_url: set.source_url,
        change_group: group,
        rule: ruleKind,
      },
      actor,
      { actorKind: "agent", quote, rule: ruleKind, source, sourceUrl: set.source_url, changeGroup: group },
    );
    outcome.review_group = group;
    outcome.review_items.push(String(review.id));
  }
  return outcome;
}

function proposedChange(item: DbRow): ProposedChange {
  const field = String(item.field) as DealChangeField;
  if (field === "contact") {
    const contact = JSON.parse(String(item.proposed_value ?? "{}")) as { name: string; email: string | null; title: string | null };
    return { field, to: contact.name, contact, quote: (item.quote as string | null) ?? null };
  }
  return { field, to: (item.proposed_value as string | null) ?? null, quote: (item.quote as string | null) ?? null };
}

/**
 * A person decides a Review group: apply all, apply only the picked ids, or keep as is.
 * Items not picked are closed as kept, which also counts as "decided differently" for rule learning.
 */
export async function resolveGroup(group: string, decision: "apply" | "dismiss", pick: string[] | null, actor: string | null) {
  const items = await queryRows<DbRow>("SELECT * FROM crm_review_items WHERE change_group = ? AND status = 'open' ORDER BY created_at", [group]);
  if (!items.length) throw new CrmError("This change was already decided.", 409);
  const results: Array<{ id: string; status: string }> = [];
  for (const item of items) {
    const apply = decision === "apply" && (!pick || pick.includes(String(item.id)));
    results.push({ id: String(item.id), status: await resolveItem(item, apply, actor) });
  }
  return { change_group: group, items: results };
}

/** Decide one deal-update row: apply it with its evidence (or keep as is), then close that row only. */
async function resolveItem(item: DbRow, apply: boolean, actor: string | null): Promise<string> {
  if (apply && item.entity === "deals" && item.record_id && item.field) {
    await applyChange(String(item.record_id), proposedChange(item), actor, {
      actorKind: "person",
      quote: (item.quote as string | null) ?? null,
      rule: (item.rule as string | null) ?? null,
      source: (item.source as string | null) ?? null,
      sourceUrl: (item.source_url as string | null) ?? null,
      changeGroup: (item.change_group as string | null) ?? null,
    });
  }
  const status = apply ? "accepted" : "dismissed";
  await updateRecord(reviewItems, String(item.id), { status, resolved_at: new Date().toISOString(), ...(actor ? { resolved_by: actor } : {}) }, actor);
  return status;
}

/** Accept or dismiss one deal-update item (the single-item resolve route); the rest of its group stays open. */
export async function resolveDealItem(item: DbRow, decision: "accept" | "dismiss", actor: string | null) {
  return { id: String(item.id), status: await resolveItem(item, decision === "accept", actor) };
}

/** Revert one deal change from the audit log. A value someone changed again since is not overwritten. */
export async function undoAuditEntry(auditId: string, actor: string | null) {
  const rows = await queryRows<DbRow>("SELECT * FROM crm_audit WHERE id = ?::bigint", [auditId]);
  const entry = rows[0];
  if (!entry) throw new CrmError("No such change", 404);
  if (entry.undone_at) throw new CrmError("This change was already undone.", 409);
  if (entry.entity !== "deals" || entry.action !== "update") throw new CrmError("Only deal changes can be undone here.", 400);
  const dealId = String(entry.record_id);
  const deal = await getRow(deals, dealId);
  if (!deal) throw new CrmError("The deal no longer exists.", 404);
  const changes = (entry.changes ?? {}) as Record<string, { from: unknown; to: unknown; person_id?: string; created?: boolean }>;
  const revert: Record<string, unknown> = {};
  for (const [field, change] of Object.entries(changes)) {
    if (field === "contact") {
      if (change.created && change.person_id) {
        const used = await queryRows<DbRow>("SELECT 1 FROM crm_activities WHERE person_id = ? LIMIT 1", [change.person_id]);
        if (used.length) throw new CrmError("That contact already has activity, so it stays. Remove it from the person's page if it is wrong.", 409);
        if (deal.person_id === change.person_id) await executeQuery("UPDATE crm_deals SET person_id = NULL, updated_at = now() WHERE id = ?", [dealId]);
        await deleteRecord(people, change.person_id, actor);
      }
      continue;
    }
    const now = deal[field];
    const wasTo = change.to === null || change.to === undefined ? null : String(change.to);
    if (!sameValue(field as DealChangeField, now, wasTo))
      throw new CrmError(`${fieldLabel(field)} was changed again since, so it was left as it is.`, 409);
    revert[field] = change.from === undefined ? null : change.from;
  }
  if (Object.keys(revert).length)
    await updateRecord(deals, dealId, revert, actor, { actorKind: "person", rule: (entry.rule as string | null) ?? null, source: "Undo" });
  await executeQuery("UPDATE crm_audit SET undone_at = now(), undone_by = ? WHERE id = ?::bigint", [actor, auditId]);
  return { id: auditId, undone: true, deal_id: dealId };
}

/** The deal an incoming message is about: named directly, the deal in the same intake call, or the only open one. */
export async function findOpenDeal(personId: string | null, companyId: string | null): Promise<string | null> {
  const settings = await readSettings();
  const open = settings.deal_stages.filter((stage) => stage.kind === "open").map((stage) => stage.id);
  for (const [column, id] of [
    ["person_id", personId],
    ["company_id", companyId],
  ] as const) {
    if (!id) continue;
    const rows = await queryRows<DbRow>(`SELECT id FROM crm_deals WHERE ${column} = ? AND (stage IS NULL OR stage = ANY(?::text[])) LIMIT 2`, [
      id,
      open as unknown as string,
    ]);
    if (rows.length === 1) return String(rows[0].id);
    if (rows.length > 1) return null;
  }
  return null;
}
