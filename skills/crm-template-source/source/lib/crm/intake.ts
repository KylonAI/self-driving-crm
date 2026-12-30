import "server-only";

import { queryRows, type DbRow } from "@/lib/db";
import { type CrmEntitySpec, type CrmFieldSpec, accounts, activities, companies, deals, people, reviewItems, tasks } from "@/lib/crm/entities";
import { type DealChangeOutcome, findOpenDeal, legacyChangeSet, parseDealChanges, proposeDealChanges } from "@/lib/crm/deal-changes";
import { onCustomerActivity } from "@/lib/crm/followups";
import { pickCompany, pickPerson } from "@/lib/crm/match";
import { CrmError, createRecord, normalizeDomain, updateRecord, writeValues } from "@/lib/crm/server";

/**
 * The one door every Automation writes customer data through. It finds the
 * company by domain and the person by email before creating anything, fills
 * only empty fields on records that already exist, sends conflicting values
 * to Review instead of overwriting, and records each activity once per
 * source + source_ref. Deal fields never bypass Review: stage, amount, close
 * date, next step and owner changes on an existing deal (deal_changes, or the
 * old deal shape) are applied only when a learned rule covers that kind of
 * change, otherwise they become one grouped Review item with the quote.
 */

const FREE_MAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "yahoo.com",
  "yahoo.co.jp",
  "ymail.ne.jp",
  "docomo.ne.jp",
  "ezweb.ne.jp",
  "au.com",
  "softbank.ne.jp",
  "i.softbank.jp",
  "ymobile.ne.jp",
  "rakuten.jp",
  "outlook.jp",
  "hotmail.co.jp",
  "live.jp",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "qq.com",
  "163.com",
  "126.com",
]);

/** Legal forms and spacing people write or leave out: "サンプル商事株式会社" and "サンプル商事" can be one company; lib/crm/match.ts decides. */
const NAME_NOISE = "(株式会社|有限会社|合同会社|[(（][株有同][)）]|㈱|㈲|[[:space:]　])";
const sameName = (column: string) => `lower(regexp_replace(${column}, '${NAME_NOISE}', '', 'g')) = lower(regexp_replace(?, '${NAME_NOISE}', '', 'g'))`;

type Input = Record<string, unknown>;

export interface IntakeOutcome {
  id: string;
  created: boolean;
  filled: string[];
}

export interface IntakeResult {
  company: IntakeOutcome | null;
  person: IntakeOutcome | null;
  account: IntakeOutcome | null;
  deal: IntakeOutcome | null;
  activity: (IntakeOutcome & { duplicate: boolean }) | null;
  task: IntakeOutcome | null;
  review_items: string[];
  deal_changes: DealChangeOutcome | null;
}

function objectPart(body: Input, key: string): Input | null {
  const value = body[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new CrmError(`${key} must be an object`, 400);
  return value as Input;
}

function emailDomain(email: unknown): string | null {
  if (typeof email !== "string" || !email.includes("@")) return null;
  const domain = email.split("@").pop()?.trim().toLowerCase() ?? "";
  return domain && !FREE_MAIL.has(domain) ? domain : null;
}

/** A calendar date as written: pg reads DATE columns as local midnight, so toISOString() can be a day early. */
function calendarDate(value: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

/** Whether an incoming value equals what the record has, and how to show the current value. */
function compareValue(field: CrmFieldSpec | undefined, current: unknown, value: unknown): { same: boolean; shown: string } {
  if (current instanceof Date) {
    if (field?.includeTime) {
      // Compare instants to the second, so "10:00+08:00" equals a stored "02:00Z".
      const incoming = Date.parse(String(value));
      const same = Number.isFinite(incoming) && Math.floor(incoming / 1000) === Math.floor(current.getTime() / 1000);
      return { same, shown: current.toISOString().slice(0, 19) };
    }
    const shown = calendarDate(current);
    return { same: shown === String(value).slice(0, 10), shown };
  }
  const numeric = field && ["number", "currency", "percent"].includes(field.type);
  const same = numeric ? Number(current) === Number(value) : String(current).toLowerCase() === String(value).toLowerCase();
  return { same, shown: String(current) };
}

/** Fills the blanks of an existing record; a different non-empty value becomes a Review item. */
async function mergeInto(
  spec: CrmEntitySpec,
  existing: DbRow,
  incoming: Input,
  source: string,
  actor: string | null,
  reviews: string[],
): Promise<string[]> {
  const values = writeValues(spec, incoming, "update");
  const meta = { actorKind: "agent" as const, source };
  const fill: Input = {};
  for (const [key, value] of Object.entries(values)) {
    if (value === null || value === undefined) continue;
    const current = existing[key];
    const empty = current === null || current === undefined || current === "";
    if (empty) {
      fill[key] = value;
      continue;
    }
    const field = spec.fields.find((item) => item.key === key);
    const { same, shown } = compareValue(field, current, value);
    if (!same && key !== "source") {
      // One open item per field and value, and a value someone already dismissed stays dismissed;
      // otherwise every hourly sync of the same email would add the same conflict again.
      const seen = await findOne(
        `SELECT id, status FROM crm_review_items
          WHERE kind = 'conflict' AND entity = ? AND record_id = ? AND field = ? AND lower(proposed_value) = lower(?)
            AND status IN ('open', 'dismissed')
          ORDER BY (status = 'open') DESC LIMIT 1`,
        [spec.id, String(existing.id), key, String(value)],
      );
      if (seen) {
        if (seen.status === "open") reviews.push(String(seen.id));
        continue;
      }
      const title = `${spec.label} ${String(existing[spec.titleField] ?? existing.id)}: ${key} differs`;
      const review = await createRecord(
        reviewItems,
        {
          title,
          kind: "conflict",
          status: "open",
          entity: spec.id,
          record_id: String(existing.id),
          field: key,
          proposed_value: String(value),
          reason: `The CRM has "${String(shown)}"; ${source} sent "${String(value)}".`,
          source,
        },
        actor,
        meta,
      );
      reviews.push(String(review.id));
    }
  }
  if (Object.keys(fill).length) await updateRecord(spec, String(existing.id), fill, actor, meta);
  return Object.keys(fill);
}

async function findOne(sql: string, params: Array<string | null>): Promise<DbRow | null> {
  const rows = await queryRows<DbRow>(sql, params);
  return rows[0] ?? null;
}

export async function runIntake(body: Input, actor: string | null): Promise<IntakeResult> {
  const source = typeof body.source === "string" && body.source.trim() ? body.source.trim().slice(0, 120) : null;
  if (!source) throw new CrmError("source is required: name the Automation, form or person sending this", 400);
  const sourceRef = typeof body.source_ref === "string" && body.source_ref.trim() ? body.source_ref.trim().slice(0, 240) : null;
  const companyIn = objectPart(body, "company");
  const personIn = objectPart(body, "person");
  const accountIn = objectPart(body, "account");
  const dealIn = objectPart(body, "deal");
  const activityIn = objectPart(body, "activity");
  const taskIn = objectPart(body, "task");
  const changeSet = parseDealChanges(body.deal_changes, body.channel);
  if (!companyIn && !personIn && !accountIn && !dealIn && !activityIn && !taskIn && !changeSet)
    throw new CrmError("Send at least one of company, person, account, deal, deal_changes, activity or task", 400);

  const reviews: string[] = [];
  const result: IntakeResult = { company: null, person: null, account: null, deal: null, activity: null, task: null, review_items: reviews, deal_changes: null };
  const agentMeta = { actorKind: "agent" as const, source };

  // Activities are idempotent: the same source + source_ref returns the first write and changes nothing.
  if (activityIn && sourceRef) {
    const existing = await findOne("SELECT id FROM crm_activities WHERE source = ? AND source_ref = ?", [source, sourceRef]);
    if (existing) {
      result.activity = { id: String(existing.id), created: false, filled: [], duplicate: true };
      return result;
    }
  }

  // Company: by domain (given, from its website, or from a work email), else by name. The same name without its legal form counts when nothing contradicts it.
  let companyId: string | null = null;
  const companyDomain =
    normalizeDomain(String(companyIn?.domain ?? "")) ??
    normalizeDomain(String(companyIn?.website ?? "")) ??
    emailDomain(personIn?.email);
  if (companyIn || companyDomain) {
    let existing = companyDomain ? await findOne("SELECT * FROM crm_companies WHERE lower(domain) = ?", [companyDomain]) : null;
    const name = typeof companyIn?.name === "string" ? companyIn.name.trim() : "";
    if (!existing && name) existing = await findOne("SELECT * FROM crm_companies WHERE lower(name) = lower(?) LIMIT 1", [name]);
    const variant = !existing && name ? pickCompany(await queryRows<DbRow>(`SELECT * FROM crm_companies WHERE ${sameName("name")}`, [name]), { name, domain: companyDomain }) : null;
    existing ??= variant;
    // The same name written another way keeps the CRM's spelling instead of asking in Review.
    const data: Input = { ...(companyIn ?? {}), ...(variant ? { name: variant.name } : {}), ...(companyDomain ? { domain: companyDomain } : {}), source };
    if (existing) {
      companyId = String(existing.id);
      result.company = { id: companyId, created: false, filled: await mergeInto(companies, existing, data, source, actor, reviews) };
    } else if (name) {
      const row = await createRecord(companies, data, actor, agentMeta);
      companyId = String(row.id);
      result.company = { id: companyId, created: true, filled: [] };
    }
  }

  // Person: by email, else by the same name in the same company (a business card or list line often has no email).
  let personId: string | null = null;
  if (personIn) {
    const email = typeof personIn.email === "string" ? personIn.email.trim().toLowerCase() : "";
    const personName = typeof personIn.name === "string" ? personIn.name.trim() : "";
    const existing = email
      ? await findOne("SELECT * FROM crm_people WHERE lower(email) = ?", [email])
      : personName && companyId
        ? pickPerson(await queryRows<DbRow>(`SELECT * FROM crm_people WHERE company_id = ? AND ${sameName("name")}`, [companyId, personName]), personIn)
        : null;
    const data: Input = { ...personIn, ...(companyId && !personIn.company_id ? { company_id: companyId } : {}), source };
    if (existing) {
      if (!email) data.name = existing.name;
      personId = String(existing.id);
      result.person = { id: personId, created: false, filled: await mergeInto(people, existing, data, source, actor, reviews) };
    } else {
      if (!data.name) data.name = email ? email.split("@")[0] : null;
      const row = await createRecord(people, data, actor, agentMeta);
      personId = String(row.id);
      result.person = { id: personId, created: true, filled: [] };
    }
    if (!companyId && existing?.company_id) companyId = String(existing.company_id);
  }

  // Account: by name within the company.
  let accountId: string | null = null;
  if (accountIn) {
    const name = typeof accountIn.name === "string" ? accountIn.name.trim() : "";
    if (!name) throw new CrmError("account.name is required", 400);
    const existing = await findOne(
      "SELECT * FROM crm_accounts WHERE lower(name) = lower(?) AND company_id IS NOT DISTINCT FROM ? LIMIT 1",
      [name, companyId],
    );
    const data: Input = { ...accountIn, ...(companyId ? { company_id: companyId } : {}), source };
    if (existing) {
      accountId = String(existing.id);
      result.account = { id: accountId, created: false, filled: await mergeInto(accounts, existing, data, source, actor, reviews) };
    } else {
      accountId = String((await createRecord(accounts, data, actor, agentMeta)).id);
      result.account = { id: accountId, created: true, filled: [] };
    }
  }

  // Deal: by name within the company.
  let dealId: string | null = null;
  if (dealIn) {
    const name = typeof dealIn.name === "string" ? dealIn.name.trim() : "";
    if (!name) throw new CrmError("deal.name is required", 400);
    const existing = await findOne(
      "SELECT * FROM crm_deals WHERE lower(name) = lower(?) AND company_id IS NOT DISTINCT FROM ? LIMIT 1",
      [name, companyId],
    );
    const links: Input = {
      ...(companyId ? { company_id: companyId } : {}),
      ...(personId ? { person_id: personId } : {}),
      ...(accountId ? { account_id: accountId } : {}),
    };
    if (existing) {
      dealId = String(existing.id);
      // Stage, amount, dates, next step and owner take the same path as deal_changes: a rule or Review, never straight in.
      const { stage, amount, next_step, next_step_date, close_date, owner, ...rest } = dealIn;
      const legacy = legacyChangeSet({ stage, amount, next_step, next_step_date, close_date, owner }, body.channel);
      if (legacy) {
        const outcome = await proposeDealChanges(dealId, legacy, source, actor);
        reviews.push(...outcome.review_items);
        result.deal_changes = outcome;
      }
      const filled = await mergeInto(deals, existing, { ...rest, ...links, source }, source, actor, reviews);
      result.deal = { id: dealId, created: false, filled: [...(result.deal_changes?.applied.map((item) => item.field) ?? []), ...filled] };
    } else {
      dealId = String((await createRecord(deals, { ...dealIn, ...links, source }, actor, agentMeta)).id);
      result.deal = { id: dealId, created: true, filled: [] };
    }
  }

  // The deal a message's proposed changes are about: named, the deal above, or the person's or company's only open deal.
  const changeDealId = changeSet ? (changeSet.deal_id ?? dealId ?? (await findOpenDeal(personId, companyId))) : null;

  if (activityIn) {
    const data: Input = {
      kind: "other",
      ...activityIn,
      ...(personId ? { person_id: personId } : {}),
      ...(companyId ? { company_id: companyId } : {}),
      ...((dealId ?? changeDealId) && !activityIn.deal_id ? { deal_id: dealId ?? changeDealId } : {}),
      ...(accountId ? { account_id: accountId } : {}),
      source,
      ...(sourceRef ? { source_ref: sourceRef } : {}),
    };
    if (!data.subject) throw new CrmError("activity.subject is required", 400);
    const row = await createRecord(activities, data, actor, agentMeta);
    result.activity = { id: String(row.id), created: true, filled: [], duplicate: false };
    // A reply, a booking or a teammate's email settles the follow-up clock on that deal now, not on the next tick.
    await onCustomerActivity(String(row.id));
  }

  if (changeSet) {
    if (changeDealId) {
      const outcome = await proposeDealChanges(changeDealId, changeSet, source, actor);
      reviews.push(...outcome.review_items);
      const earlier = result.deal_changes;
      result.deal_changes = earlier
        ? { ...outcome, applied: [...earlier.applied, ...outcome.applied], review_items: [...earlier.review_items, ...outcome.review_items], skipped: [...earlier.skipped, ...outcome.skipped], review_group: outcome.review_group ?? earlier.review_group }
        : outcome;
    } else {
      result.deal_changes = {
        deal_id: "",
        applied: [],
        review_group: null,
        review_items: [],
        skipped: changeSet.changes.map((change) => ({ field: change.field, why: "No single open deal matches this person or company; name deal_changes.deal_id." })),
      };
    }
  }

  if (taskIn) {
    const title = typeof taskIn.title === "string" ? taskIn.title.trim() : "";
    if (!title) throw new CrmError("task.title is required", 400);
    const existing = await findOne(
      "SELECT id FROM crm_tasks WHERE status = 'open' AND lower(title) = lower(?) AND person_id IS NOT DISTINCT FROM ? AND company_id IS NOT DISTINCT FROM ? LIMIT 1",
      [title, personId, companyId],
    );
    if (existing) {
      result.task = { id: String(existing.id), created: false, filled: [] };
    } else {
      const row = await createRecord(
        tasks,
        {
          status: "open",
          ...taskIn,
          ...(personId ? { person_id: personId } : {}),
          ...(companyId ? { company_id: companyId } : {}),
          ...(dealId ? { deal_id: dealId } : {}),
          ...(accountId ? { account_id: accountId } : {}),
          source,
        },
        actor,
        agentMeta,
      );
      result.task = { id: String(row.id), created: true, filled: [] };
    }
  }

  return result;
}
