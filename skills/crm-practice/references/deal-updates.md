# Deals that move from what customers say

Deals move from the customer's own words. The Gmail, Outlook and meeting recap Automations pass each message from a customer who has an open deal through the **deal reader**, one tool-free model call (`prompts/deal-reader.md`). The reader proposes changes to that deal, each with the sentence that caused it:

- **stage**: asked for a proposal, booked a demo, said the contract is signed
- **close date**: "realistically we're looking at the 10th"
- **amount**: only when they state a number
- **next step** and its date
- **new contact**: "our CFO Sam will want to see it"

The proposals go to `POST /api/intake` as `deal_changes`, in the same call as the activity they came from. Nothing writes to a deal directly: the intake decides.

```mermaid
flowchart TB
  E[Email, call recap] --> DR[Deal reader: one model call per customer message]
  DR -->|change set + quote| I[POST /api/intake]
  I --> Q{A learned rule covers this kind?}
  Q -->|yes| AP[Apply, log the quote, Undo on the deal page]
  Q -->|no| RV[Review: one grouped item, Apply all N]
  RV -->|same choice 3 times in a row| RL[(Rule, with who approved it and when)]
  RL --> Q
```

## What the intake does with a change set

1. Finds the deal: `deal_changes.deal_id`, else the deal in the same call, else the person's (or their company's) only open deal. With two open deals and no id, it writes nothing and says why in `deal_changes.skipped`.
2. Drops changes that are already true, already waiting in Review, or invalid (an unknown stage, a bad date).
3. Names each change's **kind**: field plus channel, such as "Stage from email" or "Next step from call recap".
4. **Money, ownership and Lost always ask a person.** An amount, an owner or a move to a lost stage never becomes a rule.
5. A kind that is a learned rule is applied straight away. The audit log records the rule's name, the quote, the source link and `actor_kind = rule`.
6. Everything else becomes **one grouped Review item** per message (rows that share a `change_group`). Each row keeps the quote, the source link, the old value and the reason ("No rule covers "Stage from email" yet (approved 2 of 3 in a row)").

The old deal shape (`deal: { name, stage, amount, ... }` on an existing deal) goes through the same path, so no source writes around Review. Creating a new deal still works as before.

## How a rule is learned

A kind of change becomes a rule after **three approvals in a row** in Review, with no "Keep as is" in between. The rule is read from the Review history itself, so it shows who approved and when. It stops being a rule as soon as someone keeps a change of that kind as it is, or undoes one; then three new approvals are needed. The Self-driving page lists the rules it follows and the kinds still learning ("Stage from email · 2 of 3").

This is the App's half of `how-it-learns.md`. Corrections in a thread still become written rules in the Room guideline, as before.

## Review, Undo and "why it moved"

- **Review** shows one item per message: the changes as chips, the customer's sentence, where it came from with a link, and **Apply all N**, **Pick** (choose some) or **Keep as is**. `POST /api/review-items/groups/{group}/resolve`.
- **Undo** reverts one change from the audit log: `POST /api/audit/{id}/undo`. If the value was changed again since, Undo leaves it alone and says so. Undoing a contact the reader added removes that person only if they have no activity.
- The deal page's **Why it moved** tab lists every change to stage, dates, amount, next step and contacts: who decided (a rule, a person, or the agent on create), the quote and Undo.
- The deals board shows the customer's words on a card that moved in the last day, and a dashed card in the target column for a move waiting in Review.

## Privacy

The default sync stores subject and a 280-character snippet. The reader reads the body in memory for customers with an open deal and stores only the quoted sentence. Say so in the setup interview, and set `READ_DEALS = false` in a sync if the team does not want bodies read at all.

## Before turning it on

Rehearse with `DRY_RUN = true` (shared block): the sync reads real mail and calls the reader, and logs the intake calls instead of making them. Compare the proposals with what the team actually did on those deals. If most are right, save the sync with `DRY_RUN = false`; every change still goes to Review until the team has approved a kind three times.
