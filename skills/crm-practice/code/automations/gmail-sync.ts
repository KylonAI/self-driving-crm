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
  // Reads, and intake writes that carry a source_ref (the intake ignores a repeat), are safe to retry.
  const retryable = method === 'GET' || (path === '/api/intake' && typeof (body as any)?.source_ref === 'string');
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try {
      r = await fetch(`${P2}/workspaces/${WS}/apps/${APP}/api`, {
        method: 'POST',
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, path, query, ...(body !== undefined ? { body } : {}) }),
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      if (retryable && attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
      throw new Error(`crm ${method} ${path}: ${String(e).slice(0, 200)}`);
    }
    const j: any = await r.json().catch(() => null);
    const resp = j?.result?.response;
    if (resp?.status === 404) return null;
    const status = Number(resp?.status ?? r.status);
    if (retryable && (status === 429 || status >= 500 || r.status === 429 || r.status >= 500) && attempt < 2) { await sleep(2000 * (attempt + 1)); continue; }
    if (!r.ok || !resp?.ok) throw new Error(`crm ${method} ${path}: ${r.status}/${resp?.status ?? ''} ${String(resp?.text ?? '').slice(0, 200)}`);
    return resp.body;
  }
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

/**
 * Set when the last modelJson call returned null because the model could not be reached (rate limit, overload,
 * timeout), not because it answered badly. A caller that must not lose the item checks it and retries next run.
 */
let modelUnavailable: string | null = null;

/** One tool-free model call over supplied material. Returns the parsed JSON object, or null. */
async function modelJson(system: string, input: unknown, maxTokens = 1500, model = MODEL): Promise<any | null> {
  modelUnavailable = null;
  let strict = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    let out: any;
    try {
      const res: any = await proxy.fetch('/proxy/anthropic-vertex/v1/messages', {
        method: 'POST',
        headers: { 'anthropic-version': '2023-06-01' },
        body: {
          model,
          max_tokens: maxTokens,
          system: system + (strict ? '
Return exactly one JSON object and nothing else.' : ''),
          messages: [{ role: 'user', content: JSON.stringify(input) }],
        },
        timeoutMs: 60_000,
      });
      const status = Number(res?.status ?? 200);
      out = await res.json().catch(() => null);
      if (status >= 400 || out?.type === 'error') {
        modelUnavailable = `model ${status} ${String(out?.error?.type ?? '')}`.trim();
        const after = Number(res?.headers?.get?.('retry-after'));
        if (attempt < 2) await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 30) * 1000 : 3000 * (attempt + 1));
        continue;
      }
    } catch (e) {
      modelUnavailable = String(e).slice(0, 200);
      if (attempt === 2) console.error('model', modelUnavailable);
      else await sleep(3000 * (attempt + 1));
      continue;
    }
    modelUnavailable = null;
    const text = (out?.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
    const a = text.indexOf('{');
    const z = text.lastIndexOf('}');
    if (a >= 0 && z > a) {
      try { return JSON.parse(text.slice(a, z + 1)); } catch { /* not JSON: ask once more, strictly */ }
    }
    if (strict) return null;
    strict = true;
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

// ===== Deal reader: identical in gmail-sync, outlook-sync and meeting-recap-check (see references/deal-updates.md). =====
const DEAL_READER_PROMPT = `__PASTE_prompts/deal-reader.md__`; // the prompt text from the line after "---"
const DEAL_FIELDS = new Set(['stage', 'close_date', 'amount', 'next_step', 'next_step_date', 'contact']);
const squash = (t: string) => t.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

/** Only what this person wrote: earlier messages quoted below a reply are cut off. */
function ownWords(body: string): string {
  const cut = body.split(/\n\s*(?:On [^\n]{0,200}wrote:|-{2,}\s*Original Message|_{5,})/i)[0] ?? body;
  return cut.split('\n').filter((line) => !line.trim().startsWith('>')).join('\n').slice(0, 8000);
}

type ReaderMessage = { channel: 'email' | 'call'; from: string; sent_at: string; subject: string; source_url?: string | null };

/**
 * The deal changes one customer message states, each with the sentence that caused it, as intake deal_changes.
 * Returns null when the person has no open deal, the message was logged before, or nothing changes. One tool-free
 * model call; the body is read in memory and only the quoted sentences are stored. Fails closed: an unknown deal,
 * field or stage, low confidence, or a quote not found word for word in the message is dropped.
 */
async function readDeal(email: string, message: ReaderMessage, loadBody: () => Promise<string>, logged?: { source: string; source_ref: string }): Promise<any | null> {
  const context = await crm('GET', '/api/deal-reader/context', undefined, { email });
  const deals: any[] = context?.deals ?? [];
  if (!deals.length) return null;
  if (logged) {
    const seen = await crm('GET', '/api/activities', undefined, {
      filters: JSON.stringify([{ field_id: 'source', operator: 'eq', value: logged.source }, { field_id: 'source_ref', operator: 'eq', value: logged.source_ref }]),
      limit: '1',
    });
    if (seen?.records?.length) return null; // a re-run: the intake would ignore it anyway, so skip the model call
  }
  const body = ownWords(await loadBody());
  if (!body.trim()) return null;
  const out = await modelJson(DEAL_READER_PROMPT, { today: new Date().toISOString().slice(0, 10), time_zone: context.time_zone, message: { ...message, body }, deals, stages: context.stages }, 1200);
  // The model was unreachable: fail this item so it is read again next run, instead of logging it without its changes.
  if (!out && modelUnavailable) throw new Error(`deal reader: ${modelUnavailable}`);
  if (!out || !Array.isArray(out.changes)) return null;
  const dealId = deals.some((deal) => deal.id === out.deal_id) ? out.deal_id : deals.length === 1 ? deals[0].id : null;
  if (!dealId) return null;
  const stageIds = new Set((context.stages ?? []).map((stage: any) => stage.id));
  const said = squash(body);
  const changes = out.changes
    .filter((c: any) => DEAL_FIELDS.has(c?.field) && typeof c.quote === 'string' && c.quote.length >= 8 && said.includes(squash(c.quote)))
    .filter((c: any) => Number(c.confidence ?? 0) >= 0.6 && (c.field !== 'stage' || stageIds.has(c.to)) && (c.field !== 'contact' || typeof c.name === 'string'))
    .map((c: any) => (c.field === 'contact' ? { field: 'contact', name: c.name, title: c.title ?? null, email: c.email ?? null, quote: c.quote } : { field: c.field, to: c.to, quote: c.quote }));
  if (!changes.length) return null;
  return { deal_id: dealId, channel: message.channel, quote: changes[0].quote, ...(message.source_url ? { source_url: message.source_url } : {}), changes };
}
// ===== End of deal reader. =====

// Gmail sync: one Automation per person, saved in that person's own turn so it runs under their access.
// Schedule: {"kind":"every","everyMs":900000} (15 minutes). Guide: references/sync-gmail.md. Deal changes: references/deal-updates.md.
// Every outside email lands on the person's record with its direction and Gmail thread (the follow-up clock reads both).
// A message from a customer with an open deal also goes through the deal reader; its changes ride in the same intake call.

const CONNECTION = '__CONNECTION_ID__'; // the owner's Gmail connection, from their `connection list`
const OWNER = '__OWNER_USER_ID__';
const SOURCE_ID = '__SOURCE_RECORD_ID__'; // this sync's sync_sources record
const MAILBOX = '__MAILBOX__'; // the owner's address, lowercase
const SKIP = new Set<string>(__SKIP__); // addresses or domains the person never wants recorded
const SOURCE = `Gmail · ${MAILBOX}`;
const BACKFILL_DAYS = 30;
const READ_DEALS = true; // false turns the deal reader off; email is still logged

const addresses = (value: unknown): Array<{ name: string; email: string }> =>
  String(value ?? '')
    .split(',')
    .map((part) => {
      const m = part.match(/^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/);
      const email = (m ? m[2] : part).trim().toLowerCase();
      return { name: (m ? m[1] : '').trim(), email };
    })
    .filter((a) => a.email.includes('@'));
const outside = (a: { email: string }) => !isTeam(a.email) && !SKIP.has(a.email) && !SKIP.has(domainOf(a.email)) && !MACHINE_LOCAL.test(a.email.split('@')[0] ?? '');

/** The full text of one message, read only for the deal reader and never stored. */
async function messageBody(id: string): Promise<string> {
  const b: any = await tool(CONNECTION, 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID', { message_id: id, format: 'full' });
  const text = String(b?.data?.messageText ?? b?.data?.preview?.body ?? '');
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

const saved: any = await state.get({ view: 'latest' });
const since = Number(saved?.state?.since ?? Math.floor(Date.now() / 1000) - BACKFILL_DAYS * 86400);
let newest = since;
let written = 0;
let read = 0;
let proposed = 0;
let missed = 0;
let oldestMissed = Infinity; // seconds
const missedAt: number[] = []; // seconds, every message that failed this run
let fatal: string | null = null;
// A message that could not be written holds the cursor at itself, so the next run reads it again (the intake
// ignores what already landed). One that still fails after MAX_HOLDS runs in a row is let go and reported.
const MAX_HOLDS = 12;

try {
  let nextPage: string | undefined;
  do {
    const b: any = await tool(CONNECTION, 'GMAIL_FETCH_EMAILS', {
      query: `after:${since} -in:chats`,
      max_results: 100,
      include_payload: false,
      verbose: false,
      ...(nextPage ? { ['page_' + 'token']: nextPage } : {}),
    });
    const messages: any[] = b?.data?.messages ?? [];
    for (const m of messages) {
      const at = Math.floor(Number(m.internalDate ?? Date.parse(m.messageTimestamp ?? '')) / 1000); // seconds
      if (Number.isFinite(at)) newest = Math.max(newest, at);
      const from = addresses(m.sender)[0];
      const fromMe = from?.email === MAILBOX;
      const other = (fromMe ? [...addresses(m.to), ...addresses(m.cc)] : [from]).filter(Boolean).find(outside);
      if (!other) continue; // internal or skipped
      // Mail from a personal address (gmail.com and the like) is skipped unless that person is already in the CRM:
      // a customer who writes from their own Gmail still gets their replies logged and read.
      if (!fromMe && FREE_MAIL.has(domainOf(other.email)) && !(await findPerson(other.email))) continue;
      const id = String(m.messageId ?? m.id);
      const sourceRef = `gmail:${id}`;
      const sentAt = new Date((Number.isFinite(at) ? at : Date.now() / 1000) * 1000).toISOString();
      const subject = String(m.subject || '(no subject)').slice(0, 300);
      try {
        // Only what the customer wrote can move their deal; our own emails are logged, not read for changes.
        const changes =
          READ_DEALS && !fromMe
            ? await readDeal(
                other.email,
                { channel: 'email', from: other.email, sent_at: sentAt, subject, source_url: m.threadId ? `https://mail.google.com/mail/u/0/#all/${m.threadId}` : null },
                () => messageBody(id),
                { source: SOURCE, source_ref: sourceRef },
              )
            : null;
        if (changes) read += 1;
        const out = await crm('POST', '/api/intake', {
          source: SOURCE,
          source_ref: sourceRef,
          channel: 'email',
          person: { email: other.email, ...(other.name ? { name: other.name } : {}) },
          activity: {
            kind: 'email',
            direction: fromMe ? 'out' : 'in',
            ...(m.threadId ? { thread_ref: String(m.threadId) } : {}),
            subject,
            occurred_at: sentAt,
            summary: String(m.preview?.body ?? m.snippet ?? '').slice(0, 280),
            recorded_by: OWNER,
          },
          ...(changes ? { deal_changes: changes } : {}),
        });
        proposed += (out?.deal_changes?.applied?.length ?? 0) + (out?.deal_changes?.review_items?.length ?? 0);
        written += 1;
      } catch (e) {
        missed += 1;
        if (Number.isFinite(at)) {
          oldestMissed = Math.min(oldestMissed, at);
          missedAt.push(at);
        }
        console.error('item', id, String(e).slice(0, 200));
      }
    }
    nextPage = b?.data?.nextPageToken || undefined;
  } while (nextPage);
} catch (e) {
  fatal = String(e).slice(0, 300);
}

const prior = Number(saved?.state?.total ?? 0);
// The cursor only moves after a run that finished, so a failed run is repeated and the intake ignores what already landed.
const held = Number.isFinite(oldestMissed) ? Math.min(newest, oldestMissed - 1) : newest; // `after:` is exclusive
const holds = held < newest ? (held === since ? Number(saved?.state?.holds ?? 0) + 1 : 1) : 0;
const letGo = holds > MAX_HOLDS;
// Letting go skips only what is stuck at the cursor; a message that failed for the first time this run still holds it.
const nextMissed = letGo ? Math.min(...missedAt.filter((t) => t > oldestMissed)) : Infinity;
const nextSince = !letGo ? held : Number.isFinite(nextMissed) ? Math.min(newest, nextMissed - 1) : newest;
const nextHolds = !letGo ? holds : nextSince < newest ? 1 : 0;
const skipped = letGo ? missedAt.filter((t) => t <= oldestMissed).length : 0;
if (!fatal) await saveState({ since: nextSince, holds: nextHolds, total: prior + written });
await reportSource(SOURCE_ID, written, prior + written, fatal ?? (missed ? (letGo ? `${skipped} emails kept failing after ${MAX_HOLDS} runs and were skipped` + (missed > skipped ? `; ${missed - skipped} more could not be written and are retried next run` : '') : `${missed} emails could not be written; they are retried next run`) : null));
if (fatal) {
  console.error('gmail sync failed', fatal);
  process.exit(1);
}
console.log(JSON.stringify({ written, read_for_deals: read, deal_changes: proposed, missed, dry_run: DRY_RUN }));
