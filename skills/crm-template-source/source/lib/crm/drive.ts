import "server-only";

import { queryRows, type DbRow } from "@/lib/db";
import { learnedRules } from "@/lib/crm/rules";
import { readSettings } from "@/lib/crm/settings";

/**
 * The self-driving dashboard in one read. Everything comes from the CRM's own tables: decisions from
 * crm_audit (who decided: agent, rule or person, with the quote), what waits for a person from
 * crm_review_items and the follow-up clocks, sources from crm_sync_sources. No second log table.
 *
 * Takeover number (same definition as the launch film): per week, Monday to Sunday in the team's zone,
 * "agent" = field changes an Agent, Automation or learned rule wrote straight into a company, person,
 * account or deal; "took over" = Review items created for a person. Headline: last full week.
 */

const DATA_ENTITIES = ["companies", "people", "accounts", "deals"];
const KIND = "coalesce(actor_kind, CASE WHEN left(actor, 5) = 'user_' THEN 'person' ELSE 'agent' END)";
const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : value == null ? null : String(value));
const day = (value: unknown) => (value == null ? null : value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const str = (value: unknown) => (value == null ? null : String(value));

export interface DriveChange {
  field: string;
  from: string | null;
  to: string | null;
}

export interface DriveQueueItem {
  id: string;
  kind: "deal_update" | "review" | "followup_draft" | "followup_ask";
  /** Review change group, single review item id, or follow-up clock id. */
  ref: string;
  deal_id: string | null;
  title: string;
  detail: string | null;
  quote: string | null;
  source: string | null;
  source_url: string | null;
  reason: string | null;
  changes: Array<DriveChange & { item_id: string }>;
  created_at: string;
}

export interface DriveSummary {
  org_name: string | null;
  time_zone: string;
  takeover: {
    weeks: Array<{ week: string; agent: number; person: number }>;
    last_week: { week: string; agent: number; person: number } | null;
    /** Monday of the current, partial week. */
    current_week: string;
  };
  rules: { covered: Array<{ kind: string; learned_from: Array<{ by: string | null; at: string }> }>; learning: Array<{ kind: string; approved: number }> };
  stats: { pipeline: number; deals_moved: number; emails_read: number; nudges_drafted: number; replies: number; left_waiting: number; todos: number };
  deals: Array<{
    id: string;
    name: string;
    stage: string | null;
    amount: number | null;
    close_date: string | null;
    company: string | null;
    last_move: { audit_id: string; title: string; quote: string | null; at: string; actor_kind: string; rule: string | null } | null;
    idle_days: number | null;
    clock: { status: string; reason: string; due_at: string } | null;
  }>;
  queue: DriveQueueItem[];
  plan: Array<{ id: string; due_at: string; title: string; reason: string; deal_id: string | null; deal: string | null }>;
  done: Array<{ id: string; at: string; kind: "moved" | "followup"; title: string; quote: string | null; source: string | null; rule: string | null; deal_id: string | null; undone: boolean; can_undo: boolean }>;
  sources: Array<{ id: string; label: string; lit: boolean; account: string | null }>;
}

function moveTitle(changes: Record<string, { from?: unknown; to?: unknown }>, stageLabel: (id: string | null) => string) {
  const parts: string[] = [];
  for (const [field, change] of Object.entries(changes)) {
    if (field === "stage") parts.push(`${stageLabel(str(change.from))} → ${stageLabel(str(change.to))}`);
    else if (field === "close_date") parts.push(`close ${day(change.from) ?? "none"} → ${day(change.to) ?? "none"}`);
    else if (field === "contact") parts.push(`added ${str(change.to)}`);
    else if (field === "next_step") parts.push(`next step: ${str(change.to)}`);
    else if (field === "next_step_date") parts.push(`next step date ${day(change.to)}`);
    else parts.push(`${field.replace(/_/g, " ")} → ${str(change.to)}`);
  }
  return parts.join(", ");
}

export async function driveSummary(): Promise<DriveSummary> {
  const settings = await readSettings();
  const zone = settings.time_zone;
  const stageLabel = (id: string | null) => settings.deal_stages.find((stage) => stage.id === id)?.label ?? id ?? "none";
  const openStages = settings.deal_stages.filter((stage) => stage.kind === "open").map((stage) => stage.id);

  const [weeks, dealRows, reviewRows, clockRows, doneRows, sourceRows, statRows, rules] = await Promise.all([
    queryRows<DbRow>(
      `SELECT to_char(date_trunc('week', at AT TIME ZONE ?), 'YYYY-MM-DD') AS week,
              count(*) FILTER (WHERE action = 'update' AND ${KIND} IN ('agent', 'rule') AND entity = ANY(?::text[])) AS agent,
              count(*) FILTER (WHERE action = 'create' AND entity = 'review_items') AS person
         FROM crm_audit
        WHERE at >= date_trunc('week', now() AT TIME ZONE ?) AT TIME ZONE ? - interval '35 days'
        GROUP BY 1 ORDER BY 1`,
      [zone, DATA_ENTITIES as unknown as string, zone, zone],
    ),
    queryRows<DbRow>(
      `SELECT d.id, d.name, d.stage, d.amount, d.close_date, c.name AS company,
              (SELECT row_to_json(m) FROM (
                 SELECT a.id::text AS audit_id, a.changes, a.quote, a.at, ${KIND} AS actor_kind, a.rule FROM crm_audit a
                  WHERE a.entity = 'deals' AND a.record_id = d.id AND a.action = 'update' AND a.undone_at IS NULL AND a.source IS DISTINCT FROM 'Undo'
                    AND (a.changes->'stage' IS NOT NULL OR a.changes->'close_date' IS NOT NULL OR a.changes->'contact' IS NOT NULL)
                  ORDER BY a.at DESC LIMIT 1) m) AS last_move,
              (SELECT EXTRACT(DAY FROM now() - max(x.occurred_at))::int FROM crm_activities x
                WHERE x.deal_id = d.id OR (x.person_id IS NOT NULL AND x.person_id = d.person_id)) AS idle_days,
              (SELECT row_to_json(f) FROM (SELECT status, reason, due_at FROM crm_followups
                  WHERE deal_id = d.id AND status IN ('scheduled', 'drafted', 'asked') LIMIT 1) f) AS clock
         FROM crm_deals d LEFT JOIN crm_companies c ON c.id = d.company_id
        ORDER BY d.updated_at DESC LIMIT 300`,
    ),
    queryRows<DbRow>("SELECT * FROM crm_review_items WHERE status = 'open' ORDER BY created_at DESC LIMIT 200"),
    queryRows<DbRow>(
      `SELECT f.*, d.name AS deal_name FROM crm_followups f LEFT JOIN crm_deals d ON d.id = f.deal_id
        WHERE f.status IN ('scheduled', 'drafted', 'asked') ORDER BY f.due_at LIMIT 200`,
    ),
    queryRows<DbRow>(
      `SELECT a.id::text AS id, a.entity, a.record_id, a.changes, a.quote, a.rule, a.source, a.at, a.undone_at, ${KIND} AS actor_kind,
              CASE WHEN a.entity = 'deals' THEN a.record_id ELSE f.deal_id END AS deal_id, coalesce(d.name, fd.name) AS deal_name, f.stop_reason, f.title AS clock_title
         FROM crm_audit a
         LEFT JOIN crm_deals d ON a.entity = 'deals' AND d.id = a.record_id
         LEFT JOIN crm_followups f ON a.entity = 'followups' AND f.id = a.record_id
         LEFT JOIN crm_deals fd ON fd.id = f.deal_id
        WHERE (a.entity = 'deals' AND a.action = 'update' AND ${KIND} = 'rule')
           OR (a.entity = 'followups' AND a.action = 'update' AND ${KIND} = 'agent' AND a.changes->'status' IS NOT NULL)
        ORDER BY a.at DESC LIMIT 12`,
    ),
    queryRows<DbRow>("SELECT id, label, status, account_label FROM crm_sync_sources ORDER BY created_at"),
    queryRows<DbRow>(
      `SELECT
         (SELECT coalesce(sum(amount), 0) FROM crm_deals WHERE stage IS NULL OR stage = ANY(?::text[])) AS pipeline,
         (SELECT count(*) FROM crm_audit WHERE entity = 'deals' AND action = 'update' AND undone_at IS NULL AND source IS DISTINCT FROM 'Undo' AND changes->'stage' IS NOT NULL
             AND at >= date_trunc('week', now() AT TIME ZONE ?) AT TIME ZONE ?) AS deals_moved,
         (SELECT count(*) FROM crm_activities WHERE kind IN ('email', 'message') AND direction = 'in'
             AND occurred_at >= date_trunc('week', now() AT TIME ZONE ?) AT TIME ZONE ?) AS emails_read,
         (SELECT count(*) FROM crm_audit WHERE entity = 'followups' AND changes->'status'->>'to' = 'drafted'
             AND at >= date_trunc('week', now() AT TIME ZONE ?) AT TIME ZONE ?) AS nudges_drafted,
         (SELECT count(*) FROM crm_followups WHERE stop_reason LIKE 'replied%'
             AND updated_at >= date_trunc('week', now() AT TIME ZONE ?) AT TIME ZONE ?) AS replies,
         (SELECT count(*) FROM crm_followups WHERE status IN ('scheduled', 'drafted', 'asked') AND reason = 'quiet' AND due_at <= now()) AS left_waiting,
         (SELECT count(*) FROM crm_tasks WHERE status = 'open' AND due_date <= (now() AT TIME ZONE ?)::date) AS todos`,
      [openStages as unknown as string, zone, zone, zone, zone, zone, zone, zone, zone, zone],
    ),
    learnedRules(),
  ]);

  const weekList = weeks.map((row) => ({ week: String(row.week), agent: Number(row.agent ?? 0), person: Number(row.person ?? 0) }));
  const thisWeek = await queryRows<DbRow>("SELECT to_char(date_trunc('week', now() AT TIME ZONE ?), 'YYYY-MM-DD') AS week", [zone]);
  const lastFull = [...weekList].reverse().find((row) => row.week < String(thisWeek[0]?.week ?? "")) ?? null;

  // Your turn: deal updates grouped by the message that caused them, other Review items one by one, then drafts and asks.
  const groups = new Map<string, DriveQueueItem>();
  const queue: DriveQueueItem[] = [];
  for (const row of reviewRows) {
    const group = str(row.change_group);
    const change = { item_id: String(row.id), field: String(row.field ?? ""), from: str(row.from_value), to: str(row.proposed_value) };
    if (row.kind === "deal_update" && group) {
      const existing = groups.get(group);
      if (existing) {
        // Rows arrive newest first: the earlier row's evidence fills gaps, and every distinct reason is kept.
        existing.changes.unshift(change);
        existing.quote ??= str(row.quote);
        existing.source_url ??= str(row.source_url);
        const reason = str(row.reason);
        if (reason && !(existing.reason ?? "").includes(reason)) existing.reason = existing.reason ? `${reason} ${existing.reason}` : reason;
        continue;
      }
      const item: DriveQueueItem = {
        id: `group:${group}`,
        kind: "deal_update",
        ref: group,
        deal_id: str(row.record_id),
        title: String(row.title),
        detail: null,
        quote: str(row.quote),
        source: str(row.source),
        source_url: str(row.source_url),
        reason: str(row.reason),
        changes: [change],
        created_at: iso(row.created_at) ?? "",
      };
      groups.set(group, item);
      queue.push(item);
    } else {
      queue.push({
        id: `review:${row.id}`,
        kind: "review",
        ref: String(row.id),
        deal_id: row.entity === "deals" ? str(row.record_id) : null,
        title: String(row.title),
        detail: str(row.reason),
        quote: str(row.quote),
        source: str(row.source),
        source_url: str(row.source_url),
        reason: str(row.reason),
        changes: row.field ? [change] : [],
        created_at: iso(row.created_at) ?? "",
      });
    }
  }
  for (const row of clockRows.filter((item) => item.status === "drafted" || item.status === "asked")) {
    queue.unshift({
      id: `followup:${row.id}`,
      kind: row.status === "asked" ? "followup_ask" : "followup_draft",
      ref: String(row.id),
      deal_id: str(row.deal_id),
      title: String(row.title),
      detail: str(row.detail),
      quote: null,
      source: "Follow-up clock",
      source_url: null,
      reason: str(row.reason),
      changes: [],
      created_at: iso(row.drafted_at ?? row.updated_at) ?? "",
    });
  }

  const dayAhead = Date.now() + 24 * 3600 * 1000;
  return {
    org_name: str(settings.org_name),
    time_zone: zone,
    takeover: { weeks: weekList, last_week: lastFull, current_week: String(thisWeek[0]?.week ?? "") },
    rules: {
      covered: rules.filter((rule) => rule.covered).map((rule) => ({ kind: rule.kind, learned_from: rule.learned_from })),
      learning: rules.filter((rule) => !rule.covered).map((rule) => ({ kind: rule.kind, approved: rule.approved })),
    },
    stats: {
      pipeline: Number(statRows[0]?.pipeline ?? 0),
      deals_moved: Number(statRows[0]?.deals_moved ?? 0),
      emails_read: Number(statRows[0]?.emails_read ?? 0),
      nudges_drafted: Number(statRows[0]?.nudges_drafted ?? 0),
      replies: Number(statRows[0]?.replies ?? 0),
      left_waiting: Number(statRows[0]?.left_waiting ?? 0),
      todos: Number(statRows[0]?.todos ?? 0),
    },
    deals: dealRows.map((row) => {
      const move = row.last_move as { audit_id: string; changes: Record<string, { from?: unknown; to?: unknown }>; quote: string | null; at: string; actor_kind: string; rule: string | null } | null;
      const clock = row.clock as { status: string; reason: string; due_at: string } | null;
      return {
        id: String(row.id),
        name: String(row.name),
        stage: str(row.stage),
        amount: row.amount == null ? null : Number(row.amount),
        close_date: day(row.close_date),
        company: str(row.company),
        last_move: move
          ? { audit_id: move.audit_id, title: moveTitle(move.changes ?? {}, stageLabel), quote: move.quote, at: String(move.at), actor_kind: move.actor_kind, rule: move.rule }
          : null,
        idle_days: row.idle_days == null ? null : Number(row.idle_days),
        clock: clock ? { status: clock.status, reason: clock.reason, due_at: String(clock.due_at) } : null,
      };
    }),
    queue: queue.slice(0, 30),
    plan: clockRows
      .filter((row) => row.status === "scheduled" && Date.parse(String(iso(row.due_at))) <= dayAhead)
      .slice(0, 8)
      .map((row) => ({ id: String(row.id), due_at: iso(row.due_at) ?? "", title: String(row.title), reason: String(row.reason), deal_id: str(row.deal_id), deal: str(row.deal_name) })),
    done: doneRows.map((row) => {
      const changes = (row.changes ?? {}) as Record<string, { from?: unknown; to?: unknown }>;
      const isDeal = row.entity === "deals";
      const status = str(changes.status?.to);
      const title = isDeal
        ? `${str(row.deal_name) ?? "Deal"}: ${moveTitle(changes, stageLabel)}`
        : status === "stopped"
          ? `Stopped the nudge on ${str(row.deal_name) ?? "a deal"}: ${str(row.stop_reason) ?? "settled"}`
          : status === "drafted"
            ? `Drafted a nudge for ${str(row.deal_name) ?? "a deal"}`
            : status === "sent"
              ? `Nudge sent on ${str(row.deal_name) ?? "a deal"}`
              : `${str(row.clock_title) ?? "Follow-up"}: ${status ?? "updated"}`;
      return {
        id: String(row.id),
        at: iso(row.at) ?? "",
        kind: isDeal ? ("moved" as const) : ("followup" as const),
        title,
        quote: str(row.quote),
        source: str(row.source),
        rule: str(row.rule),
        deal_id: str(row.deal_id),
        undone: Boolean(row.undone_at),
        can_undo: isDeal && !row.undone_at,
      };
    }),
    sources: sourceRows.map((row) => ({ id: String(row.id), label: String(row.label), lit: row.status === "syncing", account: str(row.account_label) })),
  };
}
