import assert from "node:assert/strict";
import { test } from "node:test";
import { alwaysAsks, businessDaysAfter, changeKind, countableDecisions, ruleKindFor, ruleStreak, weekStart, zonedTime } from "./self-driving-core";

test("kind of change names the field and the channel", () => {
  assert.equal(changeKind("stage", "email"), "Stage from email");
  assert.equal(changeKind("next_step", "call"), "Next step from call recap");
});

test("money, ownership and Lost always ask", () => {
  assert.match(alwaysAsks("amount", 100, ["lost"]) ?? "", /Money/);
  assert.match(alwaysAsks("owner", "user_1", ["lost"]) ?? "", /Ownership/);
  assert.match(alwaysAsks("stage", "lost", ["lost"]) ?? "", /Lost/);
  assert.equal(alwaysAsks("stage", "proposal", ["lost"]), null);
});

test("three approvals in a row make a rule; a keep-as-is breaks the streak", () => {
  const ok = { status: "accepted", resolved_by: "u", resolved_at: "2026-11-01" };
  const no = { status: "dismissed", resolved_by: "u", resolved_at: "2026-11-01" };
  assert.equal(ruleStreak([ok, ok, ok]).covered, true);
  assert.equal(ruleStreak([ok, ok, no, ok]).covered, false);
  assert.equal(ruleStreak([ok, ok, no, ok]).approved, 2);
  assert.equal(ruleStreak([]).approved, 0);
});

test("quiet five business days skips the weekend and lands at 09:00 local", () => {
  // Thu 2026-11-26 15:00 in Los Angeles -> Thu 2026-12-03 09:00 PST (17:00 UTC).
  const from = new Date("2026-11-26T23:00:00Z");
  assert.equal(businessDaysAfter(from, 5, "America/Los_Angeles").toISOString(), "2026-12-03T17:00:00.000Z");
  assert.equal(zonedTime("2026-07-01", 9, "America/Los_Angeles").toISOString(), "2026-07-01T16:00:00.000Z");
});

test("weeks start on Monday in the team's zone", () => {
  assert.equal(weekStart(new Date("2026-11-30T05:00:00Z"), "America/Los_Angeles"), "2026-11-23");
  assert.equal(weekStart(new Date("2026-11-30T05:00:00Z"), "UTC"), "2026-11-30");
});

test("always-ask changes count toward no rule, so they cannot teach or break one", () => {
  assert.equal(ruleKindFor("stage", "lost", "email", ["lost"]), null);
  assert.equal(ruleKindFor("amount", 5000, "email", ["lost"]), null);
  assert.equal(ruleKindFor("owner", "user_1", "call", ["lost"]), null);
  assert.equal(ruleKindFor("stage", "proposal", "email", ["lost"]), "Stage from email");
});

test("only a person's approvals teach a rule, and one click on a change group counts once", () => {
  const isPerson = (actor: string | null) => Boolean(actor?.startsWith("user_"));
  const by = (resolved_by: string | null, status = "accepted", change_group: string | null = null) => ({ status, resolved_by, resolved_at: "2026-11-01", change_group });
  assert.equal(ruleStreak(countableDecisions([by("agent_1"), by("agent_1"), by("agent_1")], isPerson)).covered, false);
  assert.equal(ruleStreak(countableDecisions([by("user_1", "accepted", "g1"), by("user_1", "accepted", "g1"), by("user_1", "accepted", "g1")], isPerson)).approved, 1);
  assert.equal(ruleStreak(countableDecisions([by("user_1", "accepted", "g1"), by("user_1", "accepted", "g2"), by("user_2")], isPerson)).covered, true);
  assert.equal(ruleStreak(countableDecisions([by("user_1"), by("agent_1", "dismissed"), by("user_1"), by("user_1")], isPerson)).approved, 1);
});
