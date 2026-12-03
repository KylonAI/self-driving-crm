import "server-only";

import { queryRows, type DbRow } from "@/lib/db";
import { actorKindOf } from "@/lib/crm/server";
import { type Decision, RULE_STREAK, countableDecisions, ruleStreak } from "@/lib/crm/self-driving-core";

/**
 * Learned rules for deal changes, read from the team's own decisions in Review. A kind of change
 * ("Stage from email") becomes a rule after three approvals in a row with no "keep as is" in between.
 * Undoing a change of that kind, or keeping as is once, drops the rule until three new approvals.
 * Money, ownership and Lost never reach this check (see alwaysAsks).
 */

export interface RuleState {
  kind: string;
  covered: boolean;
  /** Approvals in a row so far, 0 to 3. */
  approved: number;
  /** The approvals the rule was learned from, newest first, when covered. */
  learned_from: Array<{ by: string | null; at: string }>;
}

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value ?? ""));

export async function ruleState(kind: string): Promise<RuleState> {
  const undo = await queryRows<DbRow>("SELECT max(undone_at) AS at FROM crm_audit WHERE rule = ? AND undone_at IS NOT NULL", [kind]);
  const since = undo[0]?.at ? iso(undo[0].at) : null;
  const rows = await queryRows<DbRow>(
    // Read past the streak length: Agent approvals and repeat items of one change group are skipped below.
    `SELECT status, resolved_by, resolved_at, change_group FROM crm_review_items
      WHERE rule = ? AND status <> 'open' AND resolved_at IS NOT NULL ${since ? "AND resolved_at > ?" : ""}
      ORDER BY resolved_at DESC LIMIT ${RULE_STREAK * 10}`,
    since ? [kind, since] : [kind],
  );
  const decisions: Decision[] = rows.map((row) => ({
    status: String(row.status),
    resolved_by: (row.resolved_by as string | null) ?? null,
    resolved_at: iso(row.resolved_at),
    change_group: (row.change_group as string | null) ?? null,
  }));
  const streak = ruleStreak(countableDecisions(decisions, (actor) => actorKindOf(actor) === "person"));
  return {
    kind,
    covered: streak.covered,
    approved: streak.approved,
    learned_from: streak.covered ? streak.from.map((item) => ({ by: item.resolved_by, at: item.resolved_at })) : [],
  };
}

/** Every kind of change the team has decided at least once, with whether it is a rule yet. */
export async function learnedRules(): Promise<RuleState[]> {
  const kinds = await queryRows<DbRow>(
    "SELECT rule, max(resolved_at) AS last FROM crm_review_items WHERE rule IS NOT NULL AND status <> 'open' GROUP BY rule ORDER BY last DESC LIMIT 40",
  );
  return Promise.all(kinds.map((row) => ruleState(String(row.rule))));
}
