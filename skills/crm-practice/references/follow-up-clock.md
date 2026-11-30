# Follow-up clock

No customer goes quiet unnoticed. Every open deal has one clock, kept by the CRM App, and one Automation (`code/automations/followup-clock.ts`, every 15 minutes) drafts the nudge when a clock falls due. A person always taps Send (team decision, 2026-11-29).

## What starts a clock

The earliest of:

- **Quiet**: we emailed last and the customer has not replied for **5 business days** (weekends skipped, drafted at 09:00 in the CRM's time zone, `time_zone` in settings).
- **Promise**: an open follow-up from a call recap (source "Meeting recap") falls due: "you said you'd send the deck".
- **Idle**: nothing has happened on the deal for **10 business days** while it sits in an open stage.

Each clock remembers what started it (`anchor`), so one email or one promise never gets two clocks.

## What stops it

- The customer **replies** (an inbound email or message after ours; for a promise or idle clock, also one that reached the CRM after the clock started). Replies from a personal address (gmail.com and the like) count when that person is in the CRM.
- A **call is booked** or held (a meeting activity after the clock started).
- A **teammate emails** them from another mailbox.
- The deal is won or lost.
- A person taps **Don't follow up**. It stays off until something new happens on the deal.

The intake settles the clock as soon as the reply or booking lands, not only on the next tick.

## What it does when one is due

`POST /api/followups/refresh` settles every clock, starts missing ones and returns the clocks due now, with the deal, the person, our last email, its thread and the recent activity. For each one the Automation:

1. **Checks every connected mailbox** (`MAILBOXES`) for a reply, the owner's own email or a teammate's email that the sync has not logged yet, after the clock's baseline (our last email, or for a promise or idle clock the moment it is about). Drafts and chats do not count. If it finds one, it stops the clock instead of drafting. A mailbox it cannot read skips that clock this run; it never counts as silence.
2. **Checks the record thread**, root message included, for this nudge's key (`[nudge <clock id> #n]`), so a re-run never drafts twice. The clock is marked drafted only after the note and the handoff below are posted.
3. **Writes the nudge** with one tool-free model call: two to four sentences about what we last sent or promised, one easy question, the team's style rules.
4. **Hands off a Draft Card** in the customer's record thread: a one-shot turn creates the draft from the **owner's own mailbox**, replying in the **existing email thread**. Saved code cannot present a Draft Card itself, the same handoff as the meeting recap follow-up.

When the owner sends it, the next sync logs that email; the clock counts it as **nudge 1 sent** and starts the next one from it. After **2 nudges** with no reply the next due clock does not draft: it asks the owner in the record thread "keep chasing or mark lost?". **Keep chasing** starts again; **Mark lost** moves the deal to the Lost stage (a person's decision).

## Where people see it

- **Follow-ups** page: Draft ready, Scheduled ("Drafts Tue 9:00"), Stopped this week with the reason. Snooze 3 days, Don't follow up, Keep chasing, Mark lost. The old to-do list is one tap away (To-dos).
- **Deal page**: "Next follow-up" line with the same buttons.
- **Self-driving** page: drafted nudges and asks in Your turn, the next 24 hours of clocks, stopped nudges in Done by itself.

API: `GET /api/followups`, `POST /api/followups` (upsert from the clock), `POST /api/followups/{id}/snooze|stop|keep|lose`, `POST /api/followups/refresh` (`{ "dry_run": true }` writes nothing).

## Setup

1. Each teammate's mail sync must log direction and thread (the current `gmail-sync.ts` and `outlook-sync.ts` do). Older syncs without `direction` never start a quiet clock.
2. Fill `MAILBOXES` with every teammate whose mailbox the CRM syncs: workspace user id, first name, address, their own connection id, `gmail` or `outlook`. A deal owner without an entry gets no draft; the run reports it.
3. Rehearse with `DRY_RUN = true` for a week if the team wants to judge it first: each run lists the nudges it would have drafted, with their text, and writes nothing. Mark each useful or not, then save with `DRY_RUN = false`.
4. Save as one Automation for the team, every 15 minutes, by the CRM's owner, run as the CRM agent.
