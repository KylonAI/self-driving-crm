import "server-only";

import { executeQuery, queryRows, type DbRow } from "@/lib/db";
import { deals, followups } from "@/lib/crm/entities";
import { type AuditMeta, CrmError, createRecord, getRow, updateRecord } from "@/lib/crm/server";
import { readSettings } from "@/lib/crm/settings";
import { businessDaysAfter, zonedTime } from "@/lib/crm/self-driving-core";

/**
 * The follow-up clock. Every open deal gets at most one live clock, started by the first thing that
 * needs a nudge: the customer has been quiet five business days after our last email, a promise from a
 * call recap falls due, or the deal has sat idle in its stage. The App keeps the clocks; the
 * followup-clock Automation asks POST /api/followups/refresh which ones are due, drafts the nudge as a
 * Draft Card in the customer's thread and reports back. A person always sends.
 *
 * A clock stops when the customer replies, a call is booked, a teammate emails them, the deal closes or
 * a person turns it off. A nudge counts as sent when the owner's own email follows the draft; after two
 * nudges with no reply the next one asks "keep chasing or mark lost?" instead of drafting.
 */

export const QUIET_BUSINESS_DAYS = 5;
export const IDLE_BUSINESS_DAYS = 10;
export const MAX_NUDGES = 2;
const LIVE = ["scheduled", "drafted", "asked"];
const agent: AuditMeta = { actorKind: "agent", source: "Follow-up clock" };

/** When a clock's conversation baseline is: our last email, else the time its anchor names (idle), else when it started. */
function baselineOf(clock: DbRow): number {
  if (clock.last_out_at) return time(clock.last_out_at);
  const anchored = String(clock.anchor ?? "").match(/^(?:idle|quiet):(.+)$/)?.[1];
  return (anchored && Date.parse(anchored)) || time(clock.created_at);
}

/** "Nov 30" in the team's zone, for titles people read. */
function shortDate(at: number, zone: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric" }).format(new Date(at));
}

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : value == null ? null : String(value));
const time = (value: unknown) => (value == null ? 0 : value instanceof Date ? value.getTime() : Date.parse(String(value)));

interface DealRow extends DbRow {
  id: string;
  name: string;
  stage: string | null;
  owner: string | null;
  person_id: string | null;
  company_id: string | null;
}

export interface FollowupDue {
  id: string;
  action: "draft" | "ask";
  reason: string;
  title: string;
  detail: string | null;
  due_at: string;
  /** Mail with this person after this instant counts as a reply or a teammate's email: our last email, else the clock's baseline. */
  since: string;
  nudge_count: number;
  owner: string | null;
  deal: { id: string; name: string; stage: string | null; company: string | null };
  person: { id: string; name: string; email: string | null } | null;
  email_thread_ref: string | null;
  record_thread_ref: string | null;
  last_out: { at: string; subject: string; summary: string | null } | null;
  recent: Array<{ at: string; kind: string; direction: string | null; subject: string; summary: string | null }>;
}

export interface ClockChange {
  followup_id: string | null;
  deal_id: string;
  change: "created" | "rescheduled" | "stopped" | "sent";
  reason: string;
  due_at?: string;
}

async function openStages() {
  const settings = await readSettings();
  return {
    zone: settings.time_zone,
    open: settings.deal_stages.filter((stage) => stage.kind === "open").map((stage) => stage.id),
    lost: settings.deal_stages.find((stage) => stage.kind === "lost")?.id ?? null,
    label: (id: string | null) => settings.deal_stages.find((stage) => stage.id === id)?.label ?? id,
  };
}

async function dealActivities(deal: DealRow) {
  return queryRows<DbRow>(
    `SELECT id, kind, direction, subject, summary, occurred_at, created_at, recorded_by, thread_ref, person_id FROM crm_activities
      WHERE deal_id = ? OR (person_id IS NOT NULL AND person_id = ?) OR (company_id IS NOT NULL AND company_id = ?)
      ORDER BY occurred_at DESC LIMIT 60`,
    [deal.id, deal.person_id, deal.company_id],
  );
}

const isEmail = (row: DbRow) => row.kind === "email" || row.kind === "message";
const isMeeting = (row: DbRow) => row.kind === "meeting" || row.kind === "call";

async function liveClock(dealId: string) {
  const rows = await queryRows<DbRow>("SELECT * FROM crm_followups WHERE deal_id = ? AND status = ANY(?::text[]) LIMIT 1", [dealId, LIVE as unknown as string]);
  return rows[0] ?? null;
}

async function setClock(id: string, data: Record<string, unknown>, dryRun: boolean) {
  if (!dryRun) await updateRecord(followups, id, data, null, agent);
}

/**
 * Settle a deal's live clock against what happened since it started. Returns what changed.
 * Does not start new clocks; planDeal does that.
 */
async function settleDeal(deal: DealRow, acts: DbRow[], zone: string, dryRun: boolean): Promise<ClockChange[]> {
  const clock = await liveClock(deal.id);
  if (!clock) return [];
  const id = String(clock.id);
  const started = baselineOf(clock);
  const owner = (clock.owner as string | null) ?? deal.owner;
  const stop = async (reason: string): Promise<ClockChange[]> => {
    await setClock(id, { status: "stopped", stop_reason: reason }, dryRun);
    return [{ followup_id: id, deal_id: deal.id, change: "stopped", reason }];
  };
  // A reply written after our last email; for promise and idle clocks (no email of ours behind them) also a reply
  // that arrived in the CRM after the clock started, even if it was written minutes before.
  const reply = acts.find(
    (row) => isEmail(row) && row.direction === "in" && (time(row.occurred_at) > started || (!clock.last_out_at && time(row.created_at) > time(clock.created_at))),
  );
  if (reply) return stop(`replied: ${String(reply.subject).slice(0, 80)}`);
  const booked = acts.find((row) => isMeeting(row) && time(row.created_at) > time(clock.created_at));
  if (booked) return stop(`booked a call: ${String(booked.subject).slice(0, 80)}`);
  const since = clock.status === "drafted" ? time(clock.drafted_at) : started;
  const out = acts.find((row) => isEmail(row) && row.direction === "out" && time(row.occurred_at) > since);
  if (!out) return [];
  const byOwner = !owner || !out.recorded_by || out.recorded_by === owner;
  if (!byOwner) return stop("a teammate emailed them");
  if (clock.status === "drafted") {
    // The owner's email after the draft is the nudge going out: count it and start the next clock from it.
    await setClock(id, { status: "sent", stop_reason: null }, dryRun);
    const nudges = Number(clock.nudge_count ?? 0) + 1;
    const due = businessDaysAfter(new Date(time(out.occurred_at)), QUIET_BUSINESS_DAYS, zone);
    const next = {
      title: nudges >= MAX_NUDGES ? `${MAX_NUDGES} nudges, no reply: keep chasing?` : `Quiet after nudge ${nudges}`,
      deal_id: deal.id,
      ...(clock.person_id ? { person_id: clock.person_id } : {}),
      ...(owner ? { owner } : {}),
      reason: "quiet",
      detail: `Nudge ${nudges} went out ${shortDate(time(out.occurred_at), zone)}.`,
      due_at: due.toISOString(),
      status: "scheduled",
      nudge_count: nudges,
      last_out_at: iso(out.occurred_at),
      email_thread_ref: (out.thread_ref as string | null) ?? (clock.email_thread_ref as string | null) ?? null,
      record_thread_ref: (clock.record_thread_ref as string | null) ?? null,
      anchor: `quiet:${iso(out.occurred_at)}`,
    };
    const created = dryRun ? null : await createRecord(followups, next, null, agent);
    return [
      { followup_id: id, deal_id: deal.id, change: "sent", reason: `nudge ${nudges} sent` },
      { followup_id: created ? String(created.id) : null, deal_id: deal.id, change: "created", reason: "quiet", due_at: next.due_at },
    ];
  }
  if (clock.status === "asked") return stop("emailed them again");
  // Scheduled and the owner wrote again: the quiet period restarts from the newer email.
  const due = businessDaysAfter(new Date(time(out.occurred_at)), QUIET_BUSINESS_DAYS, zone);
  await setClock(
    id,
    { reason: "quiet", last_out_at: iso(out.occurred_at), due_at: due.toISOString(), email_thread_ref: (out.thread_ref as string | null) ?? null, anchor: `quiet:${iso(out.occurred_at)}` },
    dryRun,
  );
  return [{ followup_id: id, deal_id: deal.id, change: "rescheduled", reason: "you emailed again", due_at: due.toISOString() }];
}

/** Start a clock for a deal that has none, from the earliest thing that needs a nudge. */
async function planDeal(deal: DealRow, acts: DbRow[], zone: string, dryRun: boolean, label: (id: string | null) => string | null = (id) => id): Promise<ClockChange[]> {
  if (await liveClock(deal.id)) return [];
  const past = await queryRows<DbRow>("SELECT anchor, status, stop_reason, updated_at FROM crm_followups WHERE deal_id = ? ORDER BY updated_at DESC", [deal.id]);
  const anchors = new Set(past.map((row) => String(row.anchor ?? "")));
  // A person turned the clock off: stay off until something new happens on the deal.
  const off = past.find((row) => row.status === "stopped" && String(row.stop_reason ?? "").startsWith("turned off"));
  const lastTouch = Math.max(0, ...acts.map((row) => time(row.created_at)));
  if (off && lastTouch <= time(off.updated_at)) return [];

  const candidates: Array<Record<string, unknown> & { due_at: string; anchor: string }> = [];
  const lastOut = acts.find((row) => isEmail(row) && row.direction === "out");
  const lastIn = acts.find((row) => isEmail(row) && row.direction === "in");
  const meetingAfter = lastOut ? acts.find((row) => isMeeting(row) && time(row.occurred_at) > time(lastOut.occurred_at)) : undefined;
  if (lastOut && (!lastIn || time(lastIn.occurred_at) < time(lastOut.occurred_at)) && !meetingAfter) {
    candidates.push({
      title: `Quiet after "${String(lastOut.subject).slice(0, 80)}"`,
      reason: "quiet",
      detail: `No reply since our email on ${shortDate(time(lastOut.occurred_at), zone)}.`,
      due_at: businessDaysAfter(new Date(time(lastOut.occurred_at)), QUIET_BUSINESS_DAYS, zone).toISOString(),
      last_out_at: iso(lastOut.occurred_at),
      ...(lastIn ? { last_in_at: iso(lastIn.occurred_at) } : {}),
      email_thread_ref: (lastOut.thread_ref as string | null) ?? null,
      ...(lastOut.person_id ? { person_id: lastOut.person_id } : {}),
      anchor: `quiet:${iso(lastOut.occurred_at)}`,
    });
  }
  const promises = await queryRows<DbRow>(
    `SELECT id, title, to_char(due_date, 'YYYY-MM-DD') AS due, person_id, owner FROM crm_tasks
      WHERE status = 'open' AND source = 'Meeting recap' AND due_date IS NOT NULL
        AND (deal_id = ? OR (person_id IS NOT NULL AND person_id = ?) OR (company_id IS NOT NULL AND company_id = ?))
      ORDER BY due_date LIMIT 1`,
    [deal.id, deal.person_id, deal.company_id],
  );
  if (promises[0]) {
    const task = promises[0];
    candidates.push({
      title: `You promised: ${String(task.title).slice(0, 120)}`,
      reason: "promise",
      detail: `From a call recap, due ${String(task.due)}.`,
      due_at: zonedTime(String(task.due), 9, zone).toISOString(),
      ...(task.person_id ? { person_id: task.person_id } : {}),
      ...(task.owner ? { owner: task.owner } : {}),
      ...(lastOut?.thread_ref ? { email_thread_ref: lastOut.thread_ref } : {}),
      anchor: `promise:${String(task.id)}`,
    });
  }
  const lastAny = acts[0] ? time(acts[0].occurred_at) : time(deal.updated_at);
  if (lastAny) {
    const due = businessDaysAfter(new Date(lastAny), IDLE_BUSINESS_DAYS, zone);
    const stageNote = deal.stage ? ` in ${label(deal.stage)}` : "";
    candidates.push({
      title: `Idle${stageNote} since ${shortDate(lastAny, zone)}`,
      reason: "idle",
      detail: `Nothing has happened on this deal for ${IDLE_BUSINESS_DAYS} business days.`,
      due_at: due.toISOString(),
      ...(lastOut?.thread_ref ? { email_thread_ref: lastOut.thread_ref } : {}),
      anchor: `idle:${new Date(lastAny).toISOString()}`,
    });
  }
  const pick = candidates.filter((item) => !anchors.has(item.anchor)).sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at))[0];
  if (!pick) return [];
  const data = {
    deal_id: deal.id,
    ...(deal.person_id && !pick.person_id ? { person_id: deal.person_id } : {}),
    ...(deal.owner && !pick.owner ? { owner: deal.owner } : {}),
    status: "scheduled",
    nudge_count: 0,
    ...pick,
  };
  const created = dryRun ? null : await createRecord(followups, data, null, agent);
  return [{ followup_id: created ? String(created.id) : null, deal_id: deal.id, change: "created", reason: String(pick.reason), due_at: pick.due_at }];
}

async function openDeals(open: string[], dealId?: string) {
  return queryRows<DealRow>(
    `SELECT id, name, stage, owner, person_id, company_id, created_at, updated_at FROM crm_deals
      WHERE (stage IS NULL OR stage = ANY(?::text[])) ${dealId ? "AND id = ?" : ""} ORDER BY updated_at DESC LIMIT 2000`,
    dealId ? [open as unknown as string, dealId] : [open as unknown as string],
  );
}

/**
 * One pass of the clock: settle every live clock, start missing ones, and return the clocks that are due now.
 * dry_run computes the same answer and writes nothing.
 */
export async function refreshClocks(options: { dryRun?: boolean; now?: Date } = {}) {
  const dryRun = Boolean(options.dryRun);
  const now = (options.now ?? new Date()).getTime();
  const { zone, open, label } = await openStages();
  const changes: ClockChange[] = [];
  // Deals that closed or disappeared stop their clocks.
  const closed = await queryRows<DbRow>(
    `SELECT f.id, f.deal_id FROM crm_followups f LEFT JOIN crm_deals d ON d.id = f.deal_id
      WHERE f.status = ANY(?::text[]) AND (d.id IS NULL OR NOT (d.stage IS NULL OR d.stage = ANY(?::text[])))`,
    [LIVE as unknown as string, open as unknown as string],
  );
  for (const row of closed) {
    await setClock(String(row.id), { status: "stopped", stop_reason: "deal closed" }, dryRun);
    changes.push({ followup_id: String(row.id), deal_id: String(row.deal_id ?? ""), change: "stopped", reason: "deal closed" });
  }
  const dealRows = await openDeals(open);
  const context = new Map<string, { deal: DealRow; acts: DbRow[] }>();
  for (const deal of dealRows) {
    const acts = await dealActivities(deal);
    context.set(deal.id, { deal, acts });
    changes.push(...(await settleDeal(deal, acts, zone, dryRun)));
    changes.push(...(await planDeal(deal, acts, zone, dryRun, label)));
  }
  const due = await dueClocks(now, context, changes, dryRun);
  return { dry_run: dryRun, checked_deals: dealRows.length, changes, due };
}

async function dueClocks(now: number, context: Map<string, { deal: DealRow; acts: DbRow[] }>, changes: ClockChange[], dryRun: boolean): Promise<FollowupDue[]> {
  const rows = await queryRows<DbRow>("SELECT * FROM crm_followups WHERE status = 'scheduled' AND due_at <= ? ORDER BY due_at LIMIT 50", [new Date(now).toISOString()]);
  // In a dry run nothing was written, so clocks it would have created are reported from the change list.
  const planned = dryRun
    ? changes.filter((item) => item.change === "created" && item.due_at && Date.parse(item.due_at) <= now).map((item) => ({ id: `(new) ${item.deal_id}`, deal_id: item.deal_id, reason: item.reason, due_at: item.due_at, nudge_count: 0, status: "scheduled" }))
    : [];
  const settled = new Set(changes.filter((item) => item.change !== "created").map((item) => item.followup_id));
  const out: FollowupDue[] = [];
  for (const row of [...rows.filter((item) => !dryRun || !settled.has(String(item.id))), ...planned] as DbRow[]) {
    const entry = context.get(String(row.deal_id));
    if (!entry) continue;
    const { deal, acts } = entry;
    const personId = (row.person_id as string | null) ?? deal.person_id;
    const people = personId ? await queryRows<DbRow>("SELECT id, name, email FROM crm_people WHERE id = ?", [personId]) : [];
    const company = deal.company_id ? await queryRows<DbRow>("SELECT name FROM crm_companies WHERE id = ?", [deal.company_id]) : [];
    const lastOut = acts.find((act) => isEmail(act) && act.direction === "out");
    const nudges = Number(row.nudge_count ?? 0);
    out.push({
      id: String(row.id),
      action: nudges >= MAX_NUDGES ? "ask" : "draft",
      reason: String(row.reason),
      title: String(row.title ?? ""),
      detail: (row.detail as string | null) ?? null,
      due_at: iso(row.due_at) ?? "",
      since: new Date(row.id && String(row.id).startsWith("(new)") ? (lastOut ? time(lastOut.occurred_at) : now) : baselineOf(row)).toISOString(),
      nudge_count: nudges,
      owner: (row.owner as string | null) ?? deal.owner,
      deal: { id: deal.id, name: deal.name, stage: deal.stage, company: company[0] ? String(company[0].name) : null },
      person: people[0] ? { id: String(people[0].id), name: String(people[0].name), email: (people[0].email as string | null) ?? null } : null,
      email_thread_ref: (row.email_thread_ref as string | null) ?? (lastOut?.thread_ref as string | null) ?? null,
      record_thread_ref: (row.record_thread_ref as string | null) ?? null,
      last_out: lastOut ? { at: iso(lastOut.occurred_at) ?? "", subject: String(lastOut.subject), summary: (lastOut.summary as string | null) ?? null } : null,
      recent: acts.slice(0, 6).map((act) => ({
        at: iso(act.occurred_at) ?? "",
        kind: String(act.kind ?? "other"),
        direction: (act.direction as string | null) ?? null,
        subject: String(act.subject),
        summary: act.summary ? String(act.summary).slice(0, 400) : null,
      })),
    });
  }
  return out;
}

/** Called by the intake after it records an activity: a reply, booking or teammate email settles the deal's clock at once. */
export async function onCustomerActivity(activityId: string) {
  const rows = await queryRows<DbRow>("SELECT deal_id, person_id, company_id, kind FROM crm_activities WHERE id = ?", [activityId]);
  const act = rows[0];
  if (!act || !["email", "message", "meeting", "call"].includes(String(act.kind))) return;
  const live = await queryRows<DbRow>(
    `SELECT DISTINCT f.deal_id FROM crm_followups f JOIN crm_deals d ON d.id = f.deal_id
      WHERE f.status = ANY(?::text[]) AND (d.id = ? OR (d.person_id IS NOT NULL AND d.person_id = ?) OR (d.company_id IS NOT NULL AND d.company_id = ?))`,
    [LIVE as unknown as string, (act.deal_id as string | null) ?? null, (act.person_id as string | null) ?? null, (act.company_id as string | null) ?? null],
  );
  if (!live.length) return;
  const { zone } = await openStages();
  for (const row of live) {
    const dealRows = await queryRows<DealRow>("SELECT id, name, stage, owner, person_id, company_id, created_at, updated_at FROM crm_deals WHERE id = ?", [String(row.deal_id)]);
    if (dealRows[0]) await settleDeal(dealRows[0], await dealActivities(dealRows[0]), zone, false);
  }
}

const WRITABLE = new Set(["title", "detail", "due_at", "status", "stop_reason", "drafted_at", "draft_ref", "record_thread_ref", "email_thread_ref", "person_id", "owner"]);

/** POST /api/followups: the clock reports a draft or an ask on a clock (by id), or starts one for a deal. */
export async function upsertFollowup(body: Record<string, unknown>, actor: string | null) {
  const data = Object.fromEntries(Object.entries(body).filter(([key]) => WRITABLE.has(key)));
  if (typeof body.id === "string" && body.id) {
    const row = await getRow(followups, body.id);
    if (!row) throw new CrmError("Follow-up clock not found", 404);
    if (data.draft_ref && row.draft_ref === data.draft_ref) return { followup: row, unchanged: true };
    return { followup: await updateRecord(followups, body.id, data, actor, agent), unchanged: false };
  }
  const dealId = typeof body.deal_id === "string" ? body.deal_id : "";
  if (!dealId) throw new CrmError("Send id to update a clock, or deal_id, reason and due_at to start one", 400);
  const live = await liveClock(dealId);
  if (live) return { followup: await updateRecord(followups, String(live.id), data, actor, agent), unchanged: false };
  const deal = await getRow(deals, dealId);
  if (!deal) throw new CrmError("Deal not found", 404);
  const created = await createRecord(
    followups,
    {
      title: String(body.title ?? `Follow up on ${String(deal.name)}`),
      deal_id: dealId,
      reason: body.reason,
      due_at: body.due_at,
      status: "scheduled",
      nudge_count: 0,
      ...(deal.person_id ? { person_id: deal.person_id } : {}),
      ...(deal.owner ? { owner: deal.owner } : {}),
      ...data,
    },
    actor,
    agent,
  );
  return { followup: created, unchanged: false };
}

/** A person's buttons on a clock: snooze, stop (don't follow up), keep chasing, or mark the deal lost. */
export async function followupAction(id: string, action: string, body: Record<string, unknown>, actor: string | null) {
  const row = await getRow(followups, id);
  if (!row) throw new CrmError("Follow-up clock not found", 404);
  if (!LIVE.includes(String(row.status))) throw new CrmError("This clock already stopped.", 409);
  const person: AuditMeta = { actorKind: "person", source: "Follow-ups" };
  const { zone, lost } = await openStages();
  if (action === "snooze") {
    const days = Math.min(Math.max(Number(body.days ?? 3) || 3, 1), 30);
    return updateRecord(followups, id, { status: "scheduled", due_at: businessDaysAfter(new Date(), days, zone).toISOString(), detail: `Snoozed ${days} business days.` }, actor, person);
  }
  if (action === "stop") return updateRecord(followups, id, { status: "stopped", stop_reason: "turned off by a person" }, actor, person);
  if (action === "keep") {
    await executeQuery("UPDATE crm_followups SET nudge_count = 0, updated_at = now() WHERE id = ?", [id]);
    return updateRecord(followups, id, { status: "scheduled", due_at: new Date().toISOString(), detail: `Kept chasing after ${MAX_NUDGES} nudges.` }, actor, person);
  }
  if (action === "lose") {
    if (!lost) throw new CrmError("This pipeline has no Lost stage.", 400);
    if (row.deal_id) await updateRecord(deals, String(row.deal_id), { stage: lost, lost_reason: `No reply after ${MAX_NUDGES} nudges` }, actor, person);
    return updateRecord(followups, id, { status: "stopped", stop_reason: "marked lost" }, actor, person);
  }
  throw new CrmError("action must be snooze, stop, keep or lose", 400);
}

/** The deal page line: the live clock, if any. */
export async function clockForDeal(dealId: string) {
  return liveClock(dealId);
}
