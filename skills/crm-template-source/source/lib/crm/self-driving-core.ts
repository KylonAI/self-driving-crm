/**
 * Pure rules of the self-driving layer, shared by the server and the unit tests: what kind of change a
 * proposal is, which kinds always ask a person, when repeated approvals become a rule, and the
 * business-day arithmetic of the follow-up clock. No database, no "server-only".
 */

export const DEAL_CHANGE_FIELDS = ["stage", "close_date", "amount", "next_step", "next_step_date", "owner", "contact"] as const;
export type DealChangeField = (typeof DEAL_CHANGE_FIELDS)[number];

export const CHANNELS = ["email", "call", "booking", "form", "other"] as const;
export type Channel = (typeof CHANNELS)[number];

const FIELD_LABEL: Record<DealChangeField, string> = {
  stage: "Stage",
  close_date: "Close date",
  amount: "Amount",
  next_step: "Next step",
  next_step_date: "Next step date",
  owner: "Owner",
  contact: "New contact",
};

const CHANNEL_LABEL: Record<Channel, string> = {
  email: "email",
  call: "call recap",
  booking: "booking",
  form: "form",
  other: "other sources",
};

/** The kind of a change, such as "Stage from email". It is also the name of the rule that would cover it. */
export function changeKind(field: DealChangeField, channel: Channel): string {
  return `${FIELD_LABEL[field]} from ${CHANNEL_LABEL[channel]}`;
}

export function fieldLabel(field: string): string {
  return FIELD_LABEL[field as DealChangeField] ?? field;
}

/** Money, ownership and Lost never become rules: they go to a person every time. */
export function alwaysAsks(field: DealChangeField, to: unknown, lostStages: string[]): string | null {
  if (field === "amount") return "Money always asks a person.";
  if (field === "owner") return "Ownership always asks a person.";
  if (field === "stage" && typeof to === "string" && lostStages.includes(to)) return "Lost always asks a person.";
  return null;
}

/**
 * The rule a change counts toward, or null when it always asks. Money, ownership and Lost never count toward
 * any rule, so keeping a wrong "Lost" as is cannot drop "Stage from email", and approving it cannot teach it.
 */
export function ruleKindFor(field: DealChangeField, to: unknown, channel: Channel, lostStages: string[]): string | null {
  return alwaysAsks(field, to, lostStages) ? null : changeKind(field, channel);
}

/** Approvals in a row that turn a kind of change into a rule. */
export const RULE_STREAK = 3;

export interface Decision {
  status: string;
  resolved_by: string | null;
  resolved_at: string;
  /** Items from one message share a group and are decided with one click. */
  change_group?: string | null;
}

/**
 * The decisions that may teach a rule, newest first. An approval counts only when a person made it
 * (an Agent approving its own proposals must not teach itself), and one click on a change group counts
 * once however many items of the kind it held. A "keep as is" always counts, whoever made it, so it
 * can only make the CRM more careful.
 */
export function countableDecisions(latestFirst: Decision[], isPerson: (actor: string | null) => boolean): Decision[] {
  const groups = new Set<string>();
  const out: Decision[] = [];
  for (const decision of latestFirst) {
    if (decision.status === "accepted") {
      if (!isPerson(decision.resolved_by)) continue;
      if (decision.change_group) {
        if (groups.has(decision.change_group)) continue;
        groups.add(decision.change_group);
      }
    }
    out.push(decision);
  }
  return out;
}

/**
 * How many of the latest decisions of one kind were approvals in a row (newest first, stopping at the first
 * "keep as is"), and whether that makes a rule. Decisions before the kind's last Undo are not passed in.
 */
export function ruleStreak(latestFirst: Decision[]): { approved: number; covered: boolean; from: Decision[] } {
  const from: Decision[] = [];
  for (const decision of latestFirst) {
    if (decision.status !== "accepted") break;
    from.push(decision);
    if (from.length === RULE_STREAK) break;
  }
  return { approved: from.length, covered: from.length >= RULE_STREAK, from };
}

/** Parts of an instant on the wall clock of a time zone. */
function zonedParts(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  }).formatToParts(at);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return {
    date: `${get("year")}-${get("month")}-${get("day")}`,
    weekday: get("weekday"),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    second: Number(get("second")),
  };
}

/** The instant a wall-clock time in a zone falls on, such as 09:00 on 2026-12-04 in America/Los_Angeles. */
export function zonedTime(date: string, hour: number, timeZone: string): Date {
  const guess = new Date(`${date}T${String(hour).padStart(2, "0")}:00:00Z`);
  const shown = zonedParts(guess, timeZone);
  const shownUtc = Date.parse(`${shown.date}T${String(shown.hour).padStart(2, "0")}:${String(shown.minute).padStart(2, "0")}:${String(shown.second).padStart(2, "0")}Z`);
  return new Date(guess.getTime() - (shownUtc - guess.getTime()));
}

function addDays(date: string, days: number): string {
  const day = new Date(`${date}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

const WEEKEND = new Set(["Sat", "Sun"]);

/** 09:00 in the team's zone, `days` business days after `from` (weekends skipped). */
export function businessDaysAfter(from: Date, days: number, timeZone: string, hour = 9): Date {
  let date = zonedParts(from, timeZone).date;
  let left = days;
  while (left > 0) {
    date = addDays(date, 1);
    const weekday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(new Date(`${date}T12:00:00Z`));
    if (!WEEKEND.has(weekday)) left -= 1;
  }
  return zonedTime(date, hour, timeZone);
}

/** Monday of the week an instant falls in, as YYYY-MM-DD in the team's zone. */
export function weekStart(at: Date, timeZone: string): string {
  const { date, weekday } = zonedParts(at, timeZone);
  const back = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(weekday);
  return addDays(date, -Math.max(back, 0));
}

export function localDate(at: Date, timeZone: string): string {
  return zonedParts(at, timeZone).date;
}

export { addDays as addCalendarDays };
