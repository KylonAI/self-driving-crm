-- Self-driving: deal changes with their evidence, the audit log as the record of who decided, and the follow-up clock.
-- 0001 is untouched. Every statement is safe to run twice.

-- Review: the sentence that caused a change, where it came from, which change set it belongs to,
-- the kind of change (also the name of the rule that would cover it) and the value it replaces.
ALTER TABLE crm_review_items ADD COLUMN IF NOT EXISTS quote TEXT;
ALTER TABLE crm_review_items ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE crm_review_items ADD COLUMN IF NOT EXISTS change_group TEXT;
ALTER TABLE crm_review_items ADD COLUMN IF NOT EXISTS rule TEXT;
ALTER TABLE crm_review_items ADD COLUMN IF NOT EXISTS from_value TEXT;
CREATE INDEX IF NOT EXISTS crm_review_items_group_idx ON crm_review_items (change_group) WHERE change_group IS NOT NULL;
CREATE INDEX IF NOT EXISTS crm_review_items_rule_idx ON crm_review_items (rule, resolved_at DESC) WHERE rule IS NOT NULL;

-- Audit: who decided (agent, person or rule), the evidence, and whether it was undone.
-- "Done by itself", "why it moved" and the takeover number are all read from here.
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS actor_kind TEXT;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS quote TEXT;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS rule TEXT;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS source_url TEXT;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS change_group TEXT;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS undone_at TIMESTAMPTZ;
ALTER TABLE crm_audit ADD COLUMN IF NOT EXISTS undone_by TEXT;
CREATE INDEX IF NOT EXISTS crm_audit_at_idx ON crm_audit (at DESC);

-- Activities: which way an email went and the provider's thread id, so the clock knows who spoke last
-- and the nudge replies in the same email thread.
ALTER TABLE crm_activities ADD COLUMN IF NOT EXISTS direction TEXT;
ALTER TABLE crm_activities ADD COLUMN IF NOT EXISTS thread_ref TEXT;

-- Weeks and draft times are counted in the team's time zone.
ALTER TABLE crm_settings ADD COLUMN IF NOT EXISTS time_zone TEXT;

-- The follow-up clock: at most one live clock per open deal.
CREATE TABLE IF NOT EXISTS crm_followups (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  deal_id TEXT REFERENCES crm_deals (id) ON DELETE CASCADE,
  person_id TEXT REFERENCES crm_people (id) ON DELETE SET NULL,
  owner TEXT,
  reason TEXT NOT NULL,
  detail TEXT,
  due_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'scheduled',
  stop_reason TEXT,
  nudge_count INTEGER NOT NULL DEFAULT 0,
  last_out_at TIMESTAMPTZ,
  last_in_at TIMESTAMPTZ,
  drafted_at TIMESTAMPTZ,
  email_thread_ref TEXT,
  record_thread_ref TEXT,
  draft_ref TEXT,
  -- What started this clock (quiet:<our email time>, promise:<task id>, idle:<last activity time>), so one email or promise never gets two clocks.
  anchor TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS crm_followups_live_key ON crm_followups (deal_id) WHERE status IN ('scheduled', 'drafted', 'asked');
CREATE INDEX IF NOT EXISTS crm_followups_deal_idx ON crm_followups (deal_id, anchor);
CREATE INDEX IF NOT EXISTS crm_followups_due_idx ON crm_followups (status, due_at);
