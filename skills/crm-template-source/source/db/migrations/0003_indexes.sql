-- Indexes for the queries the app already runs. No table or data changes; every statement is safe to run twice.

-- Learned rules: the last Undo of each kind of change (rules.ts ruleState), run once per rule on every Drive load.
CREATE INDEX IF NOT EXISTS crm_audit_rule_undone_idx ON crm_audit (rule, undone_at DESC) WHERE rule IS NOT NULL AND undone_at IS NOT NULL;

-- Follow-up clock: promises from calls are open tasks looked up per deal, person and company (followups.ts).
CREATE INDEX IF NOT EXISTS crm_tasks_deal_idx ON crm_tasks (deal_id);
CREATE INDEX IF NOT EXISTS crm_tasks_person_idx ON crm_tasks (person_id);
CREATE INDEX IF NOT EXISTS crm_tasks_company_idx ON crm_tasks (company_id);

-- Record context: deals and activities of an account.
CREATE INDEX IF NOT EXISTS crm_deals_account_idx ON crm_deals (account_id);
CREATE INDEX IF NOT EXISTS crm_activities_account_idx ON crm_activities (account_id);

-- Default list sort and the open-deal scan in the follow-up refresh.
CREATE INDEX IF NOT EXISTS crm_deals_updated_idx ON crm_deals (updated_at DESC);
CREATE INDEX IF NOT EXISTS crm_people_updated_idx ON crm_people (updated_at DESC);
CREATE INDEX IF NOT EXISTS crm_companies_updated_idx ON crm_companies (updated_at DESC);

-- Intake: one conflict Review item per field and value (intake.ts mergeInto checks before creating one).
CREATE INDEX IF NOT EXISTS crm_review_items_conflict_idx ON crm_review_items (entity, record_id, field) WHERE kind = 'conflict';
