"use client";

import { useQuery } from "@tanstack/react-query";
import type { Route } from "next";
import Link from "next/link";
import { ArrowRight, Mail, Sparkles, Undo2 } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { toast } from "sonner";
import { ChangeChips, ClockButtons, Evidence, GroupButtons, Quote, REASON_LABEL } from "@/components/crm/self-driving";
import { RecordChip, Tag } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { api, crmKeys, useCrmAction, useResolveReview, useSettings } from "@/lib/crm/client";
import { formatDate, formatMoney, relativeTime } from "@/lib/crm/display";
import type { Stage } from "@/lib/crm/presets";
import { useOpenRecord } from "@/lib/crm/url";
import { cn } from "@/lib/utils";

/** Mirrors DriveSummary in lib/crm/drive.ts. */
export interface DriveData {
  org_name: string | null;
  time_zone: string;
  takeover: { weeks: Array<{ week: string; agent: number; person: number }>; last_week: { week: string; agent: number; person: number } | null; current_week: string };
  rules: { covered: Array<{ kind: string; learned_from: Array<{ by: string | null; at: string }> }>; learning: Array<{ kind: string; approved: number }> };
  stats: { pipeline: number; deals_moved: number; emails_read: number; nudges_drafted: number; replies: number; left_waiting: number; todos: number };
  deals: Array<{
    id: string;
    name: string;
    stage: string | null;
    amount: number | null;
    close_date: string | null;
    company: string | null;
    last_move: { audit_id: string; title: string; quote: string | null; at: string; actor_kind: string; rule: string | null } | null;
    idle_days: number | null;
    clock: { status: string; reason: string; due_at: string } | null;
  }>;
  queue: Array<{
    id: string;
    kind: "deal_update" | "review" | "followup_draft" | "followup_ask";
    ref: string;
    deal_id: string | null;
    title: string;
    detail: string | null;
    quote: string | null;
    source: string | null;
    source_url: string | null;
    reason: string | null;
    changes: Array<{ item_id: string; field: string; from: string | null; to: string | null }>;
    created_at: string;
  }>;
  plan: Array<{ id: string; due_at: string; title: string; reason: string; deal_id: string | null; deal: string | null }>;
  done: Array<{ id: string; at: string; kind: "moved" | "followup"; title: string; quote: string | null; source: string | null; rule: string | null; deal_id: string | null; undone: boolean; can_undo: boolean }>;
  sources: Array<{ id: string; label: string; lit: boolean; account: string | null }>;
}

/**
 * The Drive summary is the heaviest read in the app. Kylon's refresh push already invalidates it when data
 * changes, so polling is only a fallback: once a minute while the tab is visible, and off for pages
 * (like the deals board) that only borrow its marks.
 */
export function useDrive({ poll = true }: { poll?: boolean } = {}) {
  return useQuery({
    queryKey: crmKeys.drive(),
    queryFn: () => api<DriveData>("/api/drive"),
    refetchInterval: poll ? 60_000 : false,
    refetchIntervalInBackground: false,
  });
}

/** Suggested moves (a stage change waiting in Review) and receipts (a move in the last day, or a quiet deal) per deal. */
export function boardMarks(data: DriveData | undefined) {
  const receipts = new Map<string, { text: string; tone: "moved" | "quiet"; title?: string }>();
  const ghosts = new Map<string, string>();
  for (const deal of data?.deals ?? []) {
    const fresh = deal.last_move && Date.now() - new Date(deal.last_move.at).getTime() < 24 * 3600 * 1000;
    if (fresh && deal.last_move) {
      receipts.set(deal.id, { text: deal.last_move.quote ? `“${deal.last_move.quote}”` : deal.last_move.title, tone: "moved", title: deal.last_move.title });
    } else if (deal.clock && deal.clock.status !== "scheduled") {
      const quiet = deal.idle_days != null ? `Quiet ${deal.idle_days} days` : REASON_LABEL[deal.clock.reason] ?? "Follow-up";
      receipts.set(deal.id, { text: `${quiet} · ${deal.clock.status === "asked" ? "keep chasing?" : "nudge drafted"}`, tone: "quiet" });
    }
  }
  for (const item of data?.queue ?? []) {
    const stage = item.kind === "deal_update" ? item.changes.find((change) => change.field === "stage") : undefined;
    if (item.deal_id && stage?.to) ghosts.set(item.deal_id, stage.to);
  }
  return { receipts, ghosts };
}

/** FLIP: when a card's column changes, slide it from where it was. */
function useFlip(keys: string) {
  const nodes = useRef(new Map<string, HTMLElement>());
  const last = useRef(new Map<string, DOMRect>());
  useLayoutEffect(() => {
    const next = new Map<string, DOMRect>();
    nodes.current.forEach((node, id) => {
      const rect = node.getBoundingClientRect();
      next.set(id, rect);
      const prev = last.current.get(id);
      if (prev && (Math.abs(prev.left - rect.left) > 4 || Math.abs(prev.top - rect.top) > 4)) {
        node.animate(
          [
            { transform: `translate(${prev.left - rect.left}px, ${prev.top - rect.top}px)` },
            { transform: "translate(0,0)" },
          ],
          { duration: 700, easing: "cubic-bezier(.6,0,.2,1)" },
        );
      }
    });
    last.current = next;
  }, [keys]);
  return (id: string) => (node: HTMLElement | null) => {
    if (node) nodes.current.set(id, node);
    else nodes.current.delete(id);
  };
}

function Takeover({ data }: { data: DriveData }) {
  const last = data.takeover.last_week;
  const total = last ? last.agent + last.person : 0;
  const share = total ? Math.round(((last?.agent ?? 0) / total) * 100) : 0;
  const weeks = data.takeover.weeks.slice(-5);
  const max = Math.max(1, ...weeks.map((week) => week.agent + week.person));
  return (
    <div className="flex flex-col gap-1.5 px-6 py-4 min-[900px]:border-r min-[900px]:border-ky-divider">
      {last && total ? (
        <>
          <span className="text-[15px] leading-5 font-semibold text-ky-ink">
            You took over {last.person} of {total} decisions last week
          </span>
          <span className="mt-0.5 flex h-2 overflow-hidden rounded-full bg-ky-recessed" title={`${share}% decided by the agent`}>
            <span className="h-full bg-[var(--ky-color-accent-default)] transition-[width] duration-700" style={{ width: `${share}%` }} />
            <span className="h-full bg-clay-tint" style={{ width: `${100 - share}%` }} />
          </span>
          <span className="text-[12px] text-ky-ink-3">
            {last.agent} decided by the agent · {last.person} sent to a person · week of {formatDate(last.week)}
          </span>
        </>
      ) : (
        <>
          <span className="text-[15px] leading-5 font-semibold text-ky-ink">No full week counted yet</span>
          <span className="text-[12px] text-ky-ink-3">The takeover number starts once your syncs have written to the CRM for a full week.</span>
        </>
      )}
      {weeks.length ? (
        <div className="mt-1 flex items-end gap-1.5" aria-label="Decisions per week">
          {weeks.map((week) => {
            const sum = week.agent + week.person;
            return (
              <div key={week.week} className="flex w-9 flex-col items-center gap-0.5" title={`Week of ${week.week}: agent ${week.agent}, you ${week.person}`}>
                <div className="flex w-3 flex-col-reverse overflow-hidden rounded-[3px] bg-ky-recessed" style={{ height: 36 }}>
                  <span className="bg-[var(--ky-color-accent-default)]" style={{ height: `${(week.agent / max) * 100}%` }} />
                  <span className="bg-clay-tint" style={{ height: `${(week.person / max) * 100}%` }} />
                </div>
                <span className="text-[10.5px] text-ky-ink-3 tabular-nums">{sum ? `${Math.round((week.person / sum) * 100)}%` : "–"}</span>
                <span className="text-[10px] leading-none text-ky-ink-3">{week.week === data.takeover.current_week ? "so far" : formatDate(week.week)}</span>
              </div>
            );
          })}
          <span className="pb-7 text-[11px] text-ky-ink-3">share you took over, by week</span>
        </div>
      ) : null}
    </div>
  );
}

function Hero({ data, currency }: { data: DriveData; currency: string }) {
  const { stats } = data;
  const tiles = [
    { label: "Pipeline", value: formatMoney(stats.pipeline, currency, true), hint: "open deals" },
    { label: "Deals moved", value: String(stats.deals_moved), hint: `this week · ${stats.emails_read} customer ${stats.emails_read === 1 ? "email" : "emails"} read` },
    { label: "Nudges drafted", value: String(stats.nudges_drafted), hint: `this week · ${stats.replies} replied` },
    { label: "Left waiting", value: String(stats.left_waiting), hint: "quiet 5+ business days" },
  ];
  return (
    <section className="grid grid-cols-1 border-b border-ky-hairline min-[900px]:grid-cols-[1.6fr_repeat(4,1fr)]">
      <Takeover data={data} />
      {tiles.map((tile) => (
        <div key={tile.label} className="flex flex-col gap-1 border-t border-ky-divider px-6 py-4 min-[900px]:border-t-0 min-[900px]:border-r last:border-r-0">
          <span className="text-[12px] text-ky-ink-2">{tile.label}</span>
          <span className="text-[24px] leading-none font-semibold tracking-[-0.01em] text-ky-ink tabular-nums">{tile.value}</span>
          <span className="text-[12px] text-ky-ink-3">{tile.hint}</span>
        </div>
      ))}
    </section>
  );
}

function Rules({ data }: { data: DriveData }) {
  const { covered, learning } = data.rules;
  return (
    <section aria-label="Learned rules" className="flex flex-wrap items-center gap-1.5 border-b border-ky-hairline px-6 py-2.5 text-[12px]">
      <Sparkles className="size-3.5 text-ky-ink-3" />
      {covered.length ? (
        <span className="text-ky-ink-2">Does by itself:</span>
      ) : (
        <span className="text-ky-ink-2">No rules yet, so every deal change waits in Your turn. Approve the same kind of change 3 times in a row and it becomes a rule.</span>
      )}
      {covered.map((rule) => (
        <Tag key={rule.kind} tone="olive" title={`Learned from approvals on ${rule.learned_from.map((item) => formatDate(item.at)).join(", ")}`}>
          {rule.kind}
        </Tag>
      ))}
      {learning.slice(0, 6).map((rule) => (
        <Tag key={rule.kind} tone="sage" title="Approvals in a row so far">
          {rule.kind} · {rule.approved} of 3
        </Tag>
      ))}
    </section>
  );
}

function Road({ data, stages, currency }: { data: DriveData; stages: Stage[]; currency: string }) {
  const columns = stages.filter((stage) => stage.kind !== "lost");
  const { receipts, ghosts } = boardMarks(data);
  const open = useOpenRecord();
  const ref = useFlip(data.deals.map((deal) => `${deal.id}:${deal.stage}`).join("|"));
  return (
    <section aria-label="The road" className="flex min-w-0 flex-col gap-2">
      <header className="flex items-baseline justify-between">
        <h2 className="text-[13px] font-semibold text-ky-ink">The road</h2>
        <span className="text-[12px] text-ky-ink-3">green moved itself · dashed waits for you</span>
      </header>
      <div className="grid gap-2 overflow-x-auto" style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(112px, 1fr))` }}>
        {columns.map((stage) => {
          const deals = data.deals.filter((deal) => deal.stage === stage.id);
          const suggested = data.deals.filter((deal) => ghosts.get(deal.id) === stage.id);
          return (
            <div key={stage.id} className="flex min-h-[180px] min-w-0 flex-col gap-1.5 rounded-[12px] bg-ky-canvas p-1.5">
              <span className="flex items-baseline gap-1.5 px-1 pt-0.5 text-[12px] font-semibold text-ky-ink-2">
                {stage.label}
                <span className="font-normal text-ky-ink-3 tabular-nums">{deals.length}</span>
              </span>
              {deals.slice(0, 12).map((deal) => {
                const receipt = receipts.get(deal.id);
                return (
                  <button
                    type="button"
                    key={deal.id}
                    ref={ref(deal.id)}
                    onClick={() => open("deal", deal.id)}
                    className={cn(
                      "flex min-w-0 flex-col gap-1 rounded-[10px] border bg-ky-card p-2 text-left shadow-ky-card hover:bg-ky-hover",
                      receipt?.tone === "moved" ? "border-[color-mix(in_oklab,var(--ky-color-accent-default),transparent_45%)]" : "border-ky-hairline",
                      ghosts.has(deal.id) && "opacity-45",
                    )}
                  >
                    <span className="line-clamp-2 text-[12.5px] leading-4 font-semibold text-ky-ink [overflow-wrap:anywhere] hyphens-auto">{deal.company ?? deal.name}</span>
                    <span className="truncate text-[11.5px] text-ky-ink-2 tabular-nums">
                      {formatMoney(deal.amount, currency, true)} {deal.close_date ? `· ${formatDate(deal.close_date)}` : ""}
                    </span>
                    {receipt ? (
                      <span
                        title={receipt.title}
                        className={cn("line-clamp-2 rounded-[6px] px-1.5 py-0.5 text-[11px] leading-[14px]", receipt.tone === "moved" ? "bg-olive-tint text-olive-ink" : "bg-clay-tint text-clay-ink")}
                      >
                        {receipt.text}
                      </span>
                    ) : null}
                  </button>
                );
              })}
              {deals.length > 12 ? <span className="px-1 text-[11.5px] text-ky-ink-3">+{deals.length - 12} more</span> : null}
              {suggested.map((deal) => (
                <button
                  type="button"
                  key={`ghost-${deal.id}`}
                  onClick={() => open("deal", deal.id)}
                  className="flex min-w-0 flex-col gap-1 rounded-[10px] border-[1.5px] border-dashed border-[color-mix(in_oklab,var(--ky-color-accent-default),transparent_35%)] bg-ky-card/70 p-2 text-left"
                >
                  <span className="line-clamp-2 text-[12.5px] leading-4 font-semibold text-ky-ink [overflow-wrap:anywhere] hyphens-auto">{deal.company ?? deal.name}</span>
                  <span className="text-[11px] leading-[14px] text-olive-ink">Suggested move · waits for you</span>
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function NextDay({ data }: { data: DriveData }) {
  return (
    <section aria-label="Next 24 hours" className="flex flex-col">
      <header className="flex items-baseline justify-between border-b border-ky-divider pb-1.5">
        <h2 className="text-[13px] font-semibold text-ky-ink">Next 24 hours</h2>
        <span className="text-[12px] text-ky-ink-3">what it plans to do</span>
      </header>
      {data.plan.map((item) => (
        <div key={item.id} className="flex items-center gap-3 border-b border-ky-divider py-2 text-[12.5px]">
          <span className="w-[86px] shrink-0 text-ky-ink-3 tabular-nums">
            {new Date(item.due_at).getTime() <= Date.now() ? "Next run" : new Date(item.due_at).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" })}
          </span>
          <span className="min-w-0 flex-1 truncate text-ky-ink">
            Draft a nudge{item.deal ? ` on ${item.deal}` : ""} · {item.title}
          </span>
          <ClockButtons id={item.id} status="scheduled" compact />
        </div>
      ))}
      {data.sources.some((source) => source.lit) ? (
        <div className="flex items-center gap-3 py-2 text-[12.5px]">
          <span className="w-[86px] shrink-0 text-ky-ink-3">Every 15 min</span>
          <span className="min-w-0 flex-1 truncate text-ky-ink-2">Read new email and call recaps, propose deal moves</span>
        </div>
      ) : (
        <p className="py-6 text-center text-[13px] text-ky-ink-3">Nothing is planned: no mailbox is syncing yet. Ask the Agent in the Room to keep this CRM up to date from your mail.</p>
      )}
    </section>
  );
}

function YourTurn({ data }: { data: DriveData }) {
  const resolve = useResolveReview();
  return (
    <section aria-label="Your turn" className="flex min-w-0 flex-col">
      <header className="flex items-baseline justify-between border-b border-ky-divider pb-1.5">
        <h2 className="text-[13px] font-semibold text-ky-ink">Your turn · {data.queue.length + data.stats.todos}</h2>
        <span className="text-[12px] text-ky-ink-3">{data.queue.length ? "oldest last" : data.stats.todos ? "" : "all clear"}</span>
      </header>
      {data.stats.todos ? (
        <Link href={"/follow-ups?page=todos" as Route} className="border-b border-ky-divider py-3 text-[13px] font-semibold text-ky-ink underline underline-offset-2">
          {data.stats.todos === 1 ? "1 follow-up is due" : `${data.stats.todos} follow-ups are due`}
        </Link>
      ) : null}
      {data.queue.length + data.stats.todos === 0 ? <p className="py-6 text-center text-[13px] text-ky-ink-3">Nothing needs you.</p> : null}
      {data.queue.map((item) => (
        <article key={item.id} className="flex flex-col gap-1.5 border-b border-ky-divider py-3">
          <div className="flex min-w-0 items-center gap-2">
            <Tag tone={item.kind === "deal_update" ? "olive" : item.kind === "review" ? "sage" : item.kind === "followup_ask" ? "sun" : "clay"}>
              {item.kind === "deal_update" ? "Deal update" : item.kind === "review" ? "Review" : item.kind === "followup_ask" ? "Keep chasing?" : "Nudge drafted"}
            </Tag>
            <span className="min-w-0 truncate text-[13px] font-semibold text-ky-ink">{item.title}</span>
          </div>
          <ChangeChips changes={item.changes} />
          <Quote quote={item.quote} />
          {item.kind !== "deal_update" && item.detail ? <p className="text-[12.5px] leading-5 text-ky-ink-2">{item.detail}</p> : null}
          {item.kind === "followup_draft" ? <p className="text-[12px] text-ky-ink-3">The Draft Card waits in the customer&apos;s thread. Send it there.</p> : null}
          <Evidence source={item.source} sourceUrl={item.source_url} at={item.created_at} reason={item.kind === "deal_update" ? item.reason : null} dealId={item.deal_id} />
          {item.kind === "deal_update" ? <GroupButtons group={item.ref} count={item.changes.length} /> : null}
          {item.kind === "followup_draft" || item.kind === "followup_ask" ? <ClockButtons id={item.ref} status={item.kind === "followup_ask" ? "asked" : "drafted"} /> : null}
          {item.kind === "review" && item.changes.length ? (
            <div className="flex gap-1.5">
              <Button size="sm" variant="soft" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: item.ref, decision: "accept" }, { onError: (error) => toast.error(error.message) })}>
                Accept
              </Button>
              <Button size="sm" variant="secondary" disabled={resolve.isPending} onClick={() => resolve.mutate({ id: item.ref, decision: "dismiss" }, { onError: (error) => toast.error(error.message) })}>
                Keep current
              </Button>
            </div>
          ) : null}
        </article>
      ))}
    </section>
  );
}

function DoneByItself({ data }: { data: DriveData }) {
  const action = useCrmAction();
  return (
    <section aria-label="Done by itself" className="flex min-w-0 flex-col">
      <header className="flex items-baseline justify-between border-b border-ky-divider pb-1.5">
        <h2 className="text-[13px] font-semibold text-ky-ink">Done by itself</h2>
        <span className="text-[12px] text-ky-ink-3">latest first</span>
      </header>
      {data.done.length === 0 ? <p className="py-6 text-center text-[13px] text-ky-ink-3">Nothing yet. Moves a learned rule makes, and nudges it settles, show here.</p> : null}
      {data.done.map((entry) => {
        const Icon = entry.kind === "moved" ? ArrowRight : Mail;
        return (
          <article key={entry.id} className={cn("drive-enter flex gap-2 border-b border-ky-divider py-2", entry.undone && "opacity-50")}>
            <Icon className="mt-0.5 size-3.5 shrink-0 text-ky-ink-3" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-[12.5px] leading-5 text-ky-ink">
                {entry.title}
                {entry.undone ? <span className="text-ky-ink-3"> · undone</span> : null}
              </span>
              {entry.quote ? <span className="truncate text-[12px] text-ky-ink-2 italic">“{entry.quote}”</span> : null}
              {entry.rule && entry.kind === "moved" ? <span className="truncate text-[11.5px] text-olive-ink">Rule: {entry.rule}</span> : null}
              <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px] text-ky-ink-3">
                {entry.source ? `${entry.source} · ` : ""}
                {relativeTime(entry.at)}
                {entry.deal_id ? <RecordChip type="deal" id={entry.deal_id} name="deal" /> : null}
              </span>
            </div>
            {entry.can_undo ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={action.isPending}
                onClick={() => action.mutate({ path: `/api/audit/${entry.id}/undo` }, { onError: (error) => toast.error(error.message), onSuccess: () => toast.success("Undone") })}
              >
                <Undo2 />
                Undo
              </Button>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}

function Sources({ data }: { data: DriveData }) {
  if (!data.sources.length) return null;
  return (
    <section aria-label="Sources" className="grid grid-cols-2 gap-2 border-t border-ky-hairline px-6 py-3 min-[720px]:grid-cols-4 min-[1100px]:grid-cols-7">
      {data.sources.map((source) => (
        <div
          key={source.id}
          className={cn(
            "flex min-w-0 flex-col rounded-[10px] border px-2.5 py-1.5 text-[12px]",
            source.lit ? "border-[color-mix(in_oklab,var(--ky-color-accent-default),transparent_60%)] bg-olive-tint/50" : "border-ky-hairline bg-ky-recessed text-ky-ink-3",
          )}
        >
          <span className="flex items-center gap-1.5 font-semibold">
            <span className={cn("size-1.5 rounded-full", source.lit ? "bg-[var(--ky-color-accent-default)]" : "bg-ky-ink-3/50")} />
            <span className={cn("truncate", source.lit ? "text-ky-ink" : "text-ky-ink-3")}>{source.label}</span>
          </span>
          <span className="truncate text-ky-ink-3">{source.lit ? (source.account ?? "connected") : "not syncing"}</span>
        </div>
      ))}
    </section>
  );
}

export function DriveBoard() {
  const drive = useDrive();
  const settings = useSettings().data;
  const stages = settings?.deal_stages ?? [];
  const currency = settings?.currency ?? "USD";
  const data = drive.data;
  if (!data) {
    return <div className="p-8 text-[13px] text-ky-ink-3">{drive.isError ? drive.error.message : "Loading…"}</div>;
  }
  const syncing = data.sources.some((source) => source.lit);
  const driving = syncing && data.rules.covered.length > 0;
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto bg-ky-card">
      <header className="flex items-center justify-between gap-3 border-b border-ky-hairline px-6 py-3">
        <div className="flex min-w-0 flex-col">
          <h1 className="truncate text-[17px] font-semibold text-ky-ink">{data.org_name ?? "CRM"}</h1>
          <span className="text-[12px] text-ky-ink-3">Reads your email and calls, moves deals with the customer&apos;s words attached, and drafts the follow-ups. You send.</span>
        </div>
        <span
          className={cn("inline-flex shrink-0 items-center gap-2 rounded-full px-3 py-1 text-[12.5px] font-semibold", driving ? "bg-olive-tint text-olive-ink" : "bg-sun-tint text-sun-ink")}
          title={driving ? `${data.rules.covered.length} learned rules` : syncing ? "Learning: no rule yet" : "No mailbox is syncing yet"}
        >
          <span className={cn("size-2 rounded-full", driving ? "drive-pulse bg-[var(--ky-color-accent-default)]" : "bg-sun-ink/60")} />
          {driving ? "Self-driving · on" : syncing ? "Self-driving · learning" : "Self-driving · not started"}
        </span>
      </header>
      <Hero data={data} currency={currency} />
      <Rules data={data} />
      <div className="px-6 pt-4">
        <Road data={data} stages={stages} currency={currency} />
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-6 px-6 py-4 min-[1100px]:grid-cols-[1fr_1.15fr_1fr]">
        <NextDay data={data} />
        <YourTurn data={data} />
        <DoneByItself data={data} />
      </div>
      <Sources data={data} />
    </div>
  );
}
