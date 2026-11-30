// ===== Shared helpers: identical in every template in this folder (see README.md). =====
// Fill every __PLACEHOLDER__ before saving. Never paste a credential value into the code:
// the Automation runtime injects its own credential into the environment.
import { ctx, proxy, state } from '@kylon/workflow-sdk';

const WS = '__WORKSPACE_ID__';
const APP = '__CRM_APP_ID__'; // the CRM App
const CRM_ROOM = '__CRM_ROOM_ID__'; // the Room the CRM App lives in (record threads are created there)
const MODEL = '__MODEL__'; // a fast Claude model for sorting and short summaries; a stronger one for recaps
const RUNTIME_CREDENTIAL_ENV = '__RUNTIME_CREDENTIAL_ENV__'; // variable name from `workflow help` (Data APIs)
// Rehearsal switch: true reads everything (Connections, the CRM, the model) and writes nothing: no CRM writes,
// no workspace posts, no Connection tool that changes anything, no saved state. Each skipped write is logged.
const DRY_RUN = false;

const PX = (process.env.PROXY_API_BASE || '').replace(/\/$/, '');
const P2 = (process.env.P2_API_BASE || '').replace(/\/$/, '');
const runtimeIdentity = (): string => process.env[RUNTIME_CREDENTIAL_ENV] || '';
const proxyHeaders = () => Object.fromEntries([['x-api-key', runtimeIdentity()]]);
const authHeaders = () => Object.fromEntries([['Authorization', 'Bearer ' + runtimeIdentity()]]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Run one tool of a Connection. Rate limits and server errors are retried; any other error fails at once. */
async function tool(connection: string, name: string, args: Record<string, unknown>): Promise<any> {
  if (DRY_RUN && /SEND|CREATE|DELETE|REPLY|UPDATE|PATCH|MODIFY|MOVE|TRASH|ADD_|REMOVE_/i.test(name)) {
    console.log('[dry-run] skipped tool', name);
    return { successful: true, data: {}, dry_run: true };
  }
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${PX}/proxy/tools/execute`, {
      method: 'POST',
      headers: { ...proxyHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ connection_id: connection, tool: name, arguments: args }),
      signal: AbortSignal.timeout(90_000),
    });
    if ((r.status === 429 || r.status >= 500) && attempt < 2) { await sleep(3000 * (attempt + 1)); continue; }
    if (!r.ok) throw new Error(`${name} ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const b: any = await r.json();
    if (b?.successful === false) throw new Error(`${name}: ${String(b?.error ?? '').slice(0, 200)}`);
    return b;
  }
}

/** Call the CRM App's API. A 404 returns null: "not found" is an answer, not a failure. */
async function crm(method: string, path: string, body?: unknown, query: Record<string, string> = {}): Promise<any> {
  // A call that itself asks for a dry run ({ dry_run: true }) writes nothing, so it goes through.
  if (DRY_RUN && method !== 'GET' && (body as any)?.dry_run !== true) {
    console.log('[dry-run] crm', method, path, JSON.stringify(body ?? null).slice(0, 1500));
    return { dry_run: true };
  }
  const r = await fetch(`${P2}/workspaces/${WS}/apps/${APP}/api`, {
    method: 'POST',
    headers: { ...authHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, path, query, ...(body !== undefined ? { body } : {}) }),
  });
  const j: any = await r.json().catch(() => null);
  const resp = j?.result?.response;
  if (resp?.status === 404) return null;
  if (!r.ok || !resp?.ok) throw new Error(`crm ${method} ${path}: ${r.status}/${resp?.status ?? ''} ${String(resp?.text ?? '').slice(0, 200)}`);
  return resp.body;
}

/** Workspace REST (messages, threads, follow-ups). POSTs are never retried, so nothing is posted twice. */
async function workspace(method: string, path: string, body?: unknown): Promise<any> {
  if (DRY_RUN && method !== 'GET') {
    console.log('[dry-run] workspace', method, path.split('?')[0], JSON.stringify(body ?? null).slice(0, 1500));
    return { dry_run: true };
  }
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${P2}/workspaces/${WS}${path}`, {
      method,
      headers: { ...authHeaders(), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (r.ok) return r.status === 204 ? {} : r.json().catch(() => ({}));
    if (method === 'GET' && (r.status === 429 || r.status >= 500) && attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
    throw new Error(`workspace ${method} ${path.split('?')[0]} -> ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

/** One tool-free model call over supplied material. Returns the parsed JSON object, or null. */
async function modelJson(system: string, input: unknown, maxTokens = 1500, model = MODEL): Promise<any | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await proxy.fetch('/proxy/anthropic-vertex/v1/messages', {
        method: 'POST',
        headers: { 'anthropic-version': '2023-06-01' },
        body: {
          model,
          max_tokens: maxTokens,
          system: system + (attempt ? '\nReturn exactly one JSON object and nothing else.' : ''),
          messages: [{ role: 'user', content: JSON.stringify(input) }],
        },
        timeoutMs: 60_000,
      });
      const out: any = await res.json();
      const text = (out?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
      const a = text.indexOf('{');
      const z = text.lastIndexOf('}');
      if (a >= 0 && z > a) return JSON.parse(text.slice(a, z + 1));
    } catch (e) {
      if (attempt === 1) console.error('model', String(e).slice(0, 200));
      await sleep(3000);
    }
  }
  return null;
}

// ---- small helpers ----
const TEAM_DOMAINS = new Set<string>(__TEAM_DOMAINS__); // the team's own email domains, lowercase
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'yandex.com', 'qq.com', '163.com', '126.com']);
const MACHINE_LOCAL = /(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|notifications?|bounces?|alerts?|billing|receipts?)/i;
const ADDR = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const addrs = (v: unknown): string[] => ((Array.isArray(v) ? v.join(', ') : String(v ?? '')).match(ADDR) ?? []).map((a) => a.toLowerCase());
const domainOf = (email: string) => (email.split('@').pop() || '').toLowerCase();
const isTeam = (email: string) => [...TEAM_DOMAINS].some((d) => domainOf(email) === d || domainOf(email).endsWith('.' + d));
const workDomain = (email: string) => (FREE_MAIL.has(domainOf(email)) ? null : domainOf(email));

/** Relation and owner fields come back as [{ id, label }] (or a plain id); these read either shape. */
const relId = (v: any): string | null => (Array.isArray(v) ? (v[0]?.id ?? v[0] ?? null) : (v?.id ?? v ?? null));
const relLabel = (v: any): string => (Array.isArray(v) ? String(v[0]?.label ?? '') : String(v?.label ?? ''));

/** Find a CRM person by exact email. */
async function findPerson(email: string): Promise<any | null> {
  const b = await crm('GET', '/api/people', undefined, { filters: JSON.stringify([{ field_id: 'email', operator: 'eq', value: email.toLowerCase() }]), limit: '1' });
  return b?.records?.[0] ?? null;
}

/** Read every record of a CRM entity, page by page. */
async function listAll(path: string, filters: unknown[] = []): Promise<any[]> {
  const out: any[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 200; page++) {
    const b = await crm('GET', path, undefined, { limit: '500', ...(filters.length ? { filters: JSON.stringify(filters) } : {}), ...(cursor ? { cursor } : {}) });
    out.push(...(b?.records ?? []));
    cursor = b?.pagination?.next_cursor;
    if (!cursor) break;
  }
  return out;
}

/** Root message id from a thread-create response (field names differ between versions; log one response on the rehearsal). */
function rootIdOf(b: any): string | null {
  const c = [b?.rootMessageId, b?.root_message_id, b?.thread?.rootMessageId, b?.thread?.root_message_id, b?.thread?.id, b?.message?.parentId, b?.message?.parent_id];
  return (c.find((x) => typeof x === 'string' && x) as string) || null;
}

/** Post text in a CRM record's own thread (creates the thread on first use). Returns the thread root id. */
async function postInRecordThread(entity: string, recordId: string, text: string, mentions: string[] = []): Promise<string | null> {
  const target = [APP, entity, recordId].map(encodeURIComponent).join('/');
  const b = await workspace('POST', `/rooms/${CRM_ROOM}/agent/threads`, { target_type: 'app_record', target_id: target, text, mentions });
  return rootIdOf(b);
}

/** Update this sync's row on the CRM's Settings > Data sources page. */
async function reportSource(sourceId: string, written: number, total: number, error: string | null) {
  await crm('PATCH', `/api/sync-sources/${sourceId}`, {
    data: { status: error ? 'error' : 'syncing', last_synced_at: new Date().toISOString(), items_last_run: written, items_total: total, last_error: error },
  });
}
/** Save this Automation's state; a dry run never moves a cursor. */
async function saveState(value: Record<string, unknown>) {
  if (DRY_RUN) {
    console.log('[dry-run] state not saved', JSON.stringify(value).slice(0, 300));
    return;
  }
  await state.set(value);
}
// ===== End of shared helpers. =====

// Follow-up clock: every 15 minutes, one Automation for the team, saved by the CRM's owner and run as the CRM agent.
// Schedule: {"kind":"every","everyMs":900000}. Guide: references/follow-up-clock.md.
// The App keeps one clock per open deal (POST /api/followups/refresh): quiet five business days after our last email,
// a promise from a call recap falling due, or a deal idle in its stage. For each clock that is due this code checks
// every connected mailbox for a reply or a teammate's email the sync has not logged yet, writes the nudge with one
// tool-free model call, and hands it to a one-shot turn in the customer's record thread that creates a Draft Card
// from the owner's mailbox, replying in the existing email thread. Nothing is ever sent from here: a person taps Send
// (decision of 2026-11-29). After two unanswered nudges it asks the owner "keep chasing or mark lost?" instead.

// Every teammate whose mailbox the CRM syncs, by workspace user id. Each connection is that person's own.
const MAILBOXES: Record<string, { firstName: string; mailbox: string; connection: string; provider: 'gmail' | 'outlook' }> = __MAILBOXES__;
const STYLE_RULES = '__STYLE_RULES__'; // e.g. "Short. No dashes as punctuation. Sign with first name only."
const MAX_PER_RUN = 20;
const NUDGE_PROMPT = `You write one short follow-up email from a salesperson to a customer who has gone quiet, in the salesperson's voice.
Use only the supplied JSON: the deal, why it is due (quiet after our email, a promise we made on a call, or a deal idle in its stage),
our last email and the recent activity. Two to four sentences. Refer to what we last sent or promised by its subject, ask one easy
question, no pressure, no apology, no invented facts, prices, dates or links. Follow the style rules. Sign with the first name.
Return one JSON object: {"subject": "<Re: the last subject, or a short new one>", "body": "<plain paragraphs separated by blank lines>"}`;

const due: any = await crm('POST', '/api/followups/refresh', { dry_run: DRY_RUN });
const items: any[] = (due?.due ?? []).slice(0, MAX_PER_RUN);
const failed: string[] = [];
let drafted = 0;
let asked = 0;
let stopped = 0;

/** A reply from the customer, or an email to them from anyone on the team, after `since` and not yet in the CRM. */
async function newerMail(email: string, since: string): Promise<{ kind: 'reply' | 'teammate'; mailbox: string } | null> {
  const after = Math.floor(Date.parse(since) / 1000) + 60; // a minute past our own last email
  for (const box of Object.values(MAILBOXES)) {
    try {
      if (box.provider === 'gmail') {
        const b: any = await tool(box.connection, 'GMAIL_FETCH_EMAILS', { query: `(from:${email} OR to:${email}) after:${after}`, max_results: 10, include_payload: false, verbose: false });
        for (const m of b?.data?.messages ?? []) {
          const sender = addrs(m.sender)[0] ?? '';
          return { kind: sender === email ? 'reply' : 'teammate', mailbox: box.mailbox };
        }
      } else {
        const b: any = await tool(box.connection, 'OUTLOOK_SEARCH_MESSAGES', { query: email, top: 10 });
        for (const m of b?.data?.value ?? []) {
          const at = String(m.receivedDateTime ?? m.sentDateTime ?? '');
          if (!at || Date.parse(at) <= Date.parse(since) + 60_000) continue;
          const sender = String(m.from?.emailAddress?.address ?? '').toLowerCase();
          return { kind: sender === email ? 'reply' : 'teammate', mailbox: box.mailbox };
        }
      }
    } catch (e) {
      // A mailbox that cannot be read is not proof of silence: skip this clock this run.
      throw new Error(`mailbox ${box.mailbox} unreadable: ${String(e).slice(0, 120)}`);
    }
  }
  return null;
}

for (const item of items) {
  const key = `[nudge ${item.id} #${item.nudge_count + 1}]`;
  try {
    const person = item.person;
    const owner = item.owner ? MAILBOXES[item.owner] : undefined;
    if (!person?.email) { failed.push(`${item.id}: no contact email on the deal`); continue; }

    // 1. Never nudge someone who already answered, or whom a teammate just wrote to from another mailbox.
    const since = item.last_out?.at ?? new Date(Date.now() - 14 * 86_400_000).toISOString();
    const newer = await newerMail(person.email.toLowerCase(), since);
    if (newer) {
      await crm('POST', '/api/followups', { id: item.id, status: 'stopped', stop_reason: newer.kind === 'reply' ? `replied (found in ${newer.mailbox})` : `a teammate emailed them (${newer.mailbox})` });
      stopped += 1;
      continue;
    }

    // 2. The record thread: if this nudge was already handed off, do not post it again.
    if (item.record_thread_ref) {
      const thread = await workspace('GET', `/rooms/${CRM_ROOM}/messages/${item.record_thread_ref}/thread?limit=50`);
      const already = (thread?.replies ?? []).some((m: any) => String(m.content ?? m.text ?? '').includes(key));
      if (already) {
        await crm('POST', '/api/followups', { id: item.id, status: item.action === 'ask' ? 'asked' : 'drafted', draft_ref: key });
        continue;
      }
    }

    // 3. Two nudges and still nothing: ask the owner, do not draft a third.
    if (item.action === 'ask') {
      const mention = item.owner ? [item.owner] : [];
      const text = `${item.owner ? `@${item.owner} ` : ''}${person.name} hasn't replied to two nudges on ${item.deal.name}. Keep chasing or mark it lost? Use the buttons on the deal page or Follow-ups. ${key}`;
      const root = item.record_thread_ref ?? (await postInRecordThread('people', person.id, text, mention));
      if (item.record_thread_ref) await workspace('POST', `/rooms/${CRM_ROOM}/agent/threads`, { target_type: 'message', target_id: root, text, mentions: mention });
      await crm('POST', '/api/followups', { id: item.id, status: 'asked', draft_ref: key, ...(root ? { record_thread_ref: root } : {}) });
      asked += 1;
      continue;
    }
    if (!owner) { failed.push(`${item.id}: the deal owner has no connected mailbox in MAILBOXES`); continue; }

    // 4. The nudge text: one tool-free model call over what the CRM already holds.
    const email = await modelJson(NUDGE_PROMPT + `\nStyle rules: ${STYLE_RULES}\nSign as: ${owner.firstName}`, {
      deal: item.deal,
      reason: item.reason,
      why: item.title,
      detail: item.detail,
      customer: person,
      our_last_email: item.last_out,
      recent: item.recent,
    }, 800);
    if (!email?.subject || !email?.body) { failed.push(`${item.id}: invalid model output`); continue; }

    // 5. Mark it drafted first (keyed), then hand off: a re-run sees the key and never drafts twice.
    await crm('POST', '/api/followups', { id: item.id, status: 'drafted', drafted_at: new Date().toISOString(), draft_ref: key });
    const note = `${item.title}. Drafting a short nudge to ${person.name} from ${owner.firstName}'s mailbox; it waits here for ${owner.firstName} to send. ${key}`;
    const root = item.record_thread_ref ?? (await postInRecordThread('people', person.id, note, []));
    if (item.record_thread_ref) await workspace('POST', `/rooms/${CRM_ROOM}/agent/threads`, { target_type: 'message', target_id: root, text: note });
    if (!root && !DRY_RUN) throw new Error('could not open the record thread');
    if (root) await crm('POST', '/api/followups', { id: item.id, record_thread_ref: root });
    // Saved code cannot present a Draft Card, so a one-shot turn in the same thread creates it.
    await workspace('POST', `/rooms/${CRM_ROOM}/followups`, {
      title: `Follow up: draft the nudge to ${person.name}`,
      due_at: new Date(Date.now() + 60_000).toISOString(),
      thread_root_message_id: root,
      notify_user_ids: item.owner ? [item.owner] : [],
      message: [
        `Create an email Draft Card from ${owner.firstName}'s mailbox (connection ${owner.connection}, ${owner.mailbox}) to ${person.email}.`,
        item.email_thread_ref
          ? `Reply in the existing email thread ${item.email_thread_ref} with the provider's reply tool; if it cannot be found, start a new draft and say it will not thread.`
          : 'Find the latest email thread with this person and reply in it; if there is none, start a new draft.',
        'Write HTML paragraphs and use the sender\'s usual signature. Never send: the Draft Card is the only output.',
        `If you cannot use ${owner.firstName}'s mailbox in this turn, say so here and ask ${owner.firstName} to reply in this thread.`,
        `Subject: ${email.subject}`,
        `Body:\n${email.body}`,
      ].join('\n'),
    });
    if (DRY_RUN) console.log('[dry-run] nudge', JSON.stringify({ to: person.name, reason: item.reason, subject: email.subject, body: email.body }).slice(0, 1200));
    drafted += 1;
  } catch (e) {
    failed.push(`${item.id}: ${String(e).slice(0, 200)}`);
  }
}

console.log(JSON.stringify({ dry_run: DRY_RUN, checked_deals: due?.checked_deals ?? 0, clock_changes: (due?.changes ?? []).length, due: items.length, drafted, asked, stopped, failed: failed.length }));
if (failed.length) { console.error(failed.join('\n')); process.exit(1); }
