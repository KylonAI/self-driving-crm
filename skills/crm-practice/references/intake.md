# Writing through the CRM's intake

`POST /api/intake` is the only way syncs and imports write customer data. Read the App's contract with `app docs <app_id>` for the full schema.

What it does with each call:

- **Company** matched by domain (given, from `website`, or from the person's work email), else by name. A Japanese name matches with or without its legal form (株式会社, 有限会社, 合同会社), unless the domain or the legal form differs or several companies fit. Created only when it has a name.
- **Person** matched by email. Without an email, by the same name in the same company: by the whole phone number when several share the name (`+81 90…` and `090…` are one number), never when the phone differs. If that does not single one out, a new person is created, so send email and phone whenever there are any.
- Existing records only get their **empty** fields filled. A different non-empty value becomes an open Review item instead of overwriting.
- **Activity** recorded once per `source` + `source_ref`: a repeat returns `duplicate: true` and changes nothing. This is what makes re-runs and backfills safe.
- **Deal** matched by name within its company. A new deal is created with what you send; on an existing deal, stage, amount, close date, next step and owner never change directly: they become `deal_changes` (below).
- **Deal changes** (`deal_changes`, usually from the deal reader) are applied only when a learned rule covers that kind of change, otherwise they wait as one grouped Review item with the customer's quote. Money, ownership and Lost always ask. Details: `deal-updates.md`.
- **Emails** carry `direction` (`in` from the customer, `out` from the team) and `thread_ref` (the provider's thread id). The follow-up clock needs both; a reply or booking settles the deal's clock at once.
- **Follow-up** (task) not repeated while an open one with the same title exists for the same person and company.

Shape:

```json
{
  "source": "Gmail · <mailbox address>",
  "source_ref": "gmail:18c2f0a9b1",
  "company": { "name": "Northwind", "domain": "northwind.io" },
  "person": { "name": "Lee Park", "email": "<their email address>", "title": "COO" },
  "activity": {
    "kind": "email",
    "subject": "Re: pilot scope",
    "occurred_at": "2026-11-10T16:04:00Z",
    "summary": "Asked for pricing for 20 seats.",
    "direction": "in",
    "thread_ref": "<provider thread id>",
    "recorded_by": "<owner user id>"
  },
  "channel": "email",
  "deal_changes": {
    "quote": "Can you send pricing for 20 seats? We'd like to decide by the 20th.",
    "source_url": "<link to the email>",
    "changes": [
      { "field": "stage", "to": "proposal" },
      { "field": "close_date", "to": "2026-11-20" }
    ]
  },
  "task": { "title": "Send pricing for 20 seats", "due_date": "2026-11-13", "owner": "<owner user id>" }
}
```

Rules for sync code:

- `source` names the sync and the account, `source_ref` is the provider's own id with a prefix. Never reuse a `source_ref` for a different item.
- Send one call per item; on a transient failure retry that item once, then record it as missed and continue.
- After the run, `PATCH /api/sync-sources/<source_record_id>` with `{ "status": "syncing", "last_synced_at": "<now>", "items_last_run": n, "items_total": total, "last_error": null }`, or `status: "error"` and `last_error` when the run could not finish (an expired sign-in, a quota).
