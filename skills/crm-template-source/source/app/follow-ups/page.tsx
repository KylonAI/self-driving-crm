"use client";

import { Check } from "lucide-react";
import { Suspense, useMemo } from "react";
import { ObjectPage } from "@/components/crm/object-page";
import { PageFrame } from "@/components/crm/page-frame";
import { RecordPanel } from "@/components/crm/record-view";
import { Segmented } from "@/components/crm/segmented";
import { ClockButtons, REASON_LABEL } from "@/components/crm/self-driving";
import { EmptyState, InlineError, MemberChip, PageLoading, RecordChip, SkeletonRows, Tag } from "@/components/crm/ui";
import { type CrmRecord, relationOf, text, useRecords, useUpdateRecord } from "@/lib/crm/client";
import { formatDate, relativeTime, todayIso } from "@/lib/crm/display";
import { parseRecordParam, useQueryState } from "@/lib/crm/url";
import { readUrlState } from "@/lib/url-state";
import { cn } from "@/lib/utils";

const VIEWS = ["open", "done"] as const;
const PAGES = ["clocks", "todos"] as const;

function whenLabel(value: string | null) {
  if (!value) return "";
  const at = new Date(value);
  if (at.getTime() <= Date.now()) return "on the next run";
  return at.toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function ClockRow({ clock }: { clock: CrmRecord }) {
  const deal = relationOf(clock.data.deal_id);
  const person = relationOf(clock.data.person_id);
  const status = String(clock.data.status ?? "");
  const reason = String(clock.data.reason ?? "");
  const live = ["scheduled", "drafted", "asked"].includes(status);
  return (
    <li className="flex flex-col gap-1.5 border-b border-ky-divider py-3 min-[720px]:flex-row min-[720px]:items-start min-[720px]:gap-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <Tag tone={reason === "promise" ? "sun" : reason === "idle" ? "clay" : "sage"}>{REASON_LABEL[reason] ?? reason}</Tag>
          <span className="min-w-0 text-[13px] font-semibold text-ky-ink">
            {person ? `${person.label} · ` : ""}
            {String(clock.data.title ?? "")}
          </span>
        </span>
        <span className="flex flex-wrap items-center gap-2 text-[12px] text-ky-ink-3">
          {status === "scheduled" ? <span>Drafts {whenLabel(text(clock, "due_at"))}</span> : null}
          {status === "drafted" ? <span>Draft ready in the customer&apos;s thread · {relativeTime(text(clock, "drafted_at"))}</span> : null}
          {status === "asked" ? <span>{String(clock.data.nudge_count ?? 2)} nudges, no reply · keep chasing or mark lost?</span> : null}
          {!live ? <span>{status === "sent" ? "Nudge sent" : `Stopped: ${text(clock, "stop_reason") ?? "closed"}`} · {relativeTime(clock.updated_at)}</span> : null}
          {text(clock, "detail") && live ? <span>· {text(clock, "detail")}</span> : null}
          {deal ? <RecordChip type="deal" id={deal.id} name={deal.label} /> : null}
          <MemberChip userId={text(clock, "owner")} />
        </span>
      </div>
      {live ? <ClockButtons id={clock.record_id} status={status} compact /> : null}
    </li>
  );
}

/** Every open deal has a clock: drafts waiting for a person, what is scheduled, and what stopped by itself this week. */
function Clocks() {
  const weekAgo = useMemo(() => new Date(Date.now() - 7 * 86400000).toISOString(), []);
  const live = useRecords("followups", { filters: [{ field_id: "status", operator: "in", value: ["scheduled", "drafted", "asked"] }], sorts: [{ field_id: "due_at", direction: "asc" }] });
  const ended = useRecords("followups", {
    filters: [
      { field_id: "status", operator: "in", value: ["stopped", "sent"] },
      { field_id: "updated_at", operator: "gte", value: weekAgo },
    ],
    sorts: [{ field_id: "updated_at", direction: "desc" }],
  });
  const ready = live.rows.filter((row) => row.data.status !== "scheduled");
  const scheduled = live.rows.filter((row) => row.data.status === "scheduled");
  const sections: Array<[string, CrmRecord[]]> = [
    [`Draft ready · ${ready.length}`, ready],
    [`Scheduled · ${scheduled.length}`, scheduled],
    ["Stopped · this week", ended.rows],
  ];
  if (live.isError) return <InlineError message={live.error.message} />;
  if (live.isPending) return <SkeletonRows columns={3} />;
  if (!live.rows.length && !ended.rows.length)
    return <EmptyState title="No reminders yet. Once the Agent keeps this CRM up to date from your mail, every open deal gets one: it drafts a nudge when a customer goes quiet, a promise falls due or a deal sits idle." />;
  return (
    <div className="flex flex-col gap-6">
      {sections.map(([title, rows]) =>
        rows.length ? (
          <section key={title} className="flex flex-col">
            <h2 className="border-b border-ky-hairline pb-1.5 text-[13px] font-semibold text-ky-ink">{title}</h2>
            <ul>
              {rows.map((row) => (
                <ClockRow key={row.record_id} clock={row} />
              ))}
            </ul>
          </section>
        ) : null,
      )}
    </div>
  );
}

function PageSwitch({ value, onChange }: { value: (typeof PAGES)[number]; onChange: (next: (typeof PAGES)[number]) => void }) {
  return (
    <Segmented
      label="Follow-ups page"
      value={value}
      onChange={(next) => onChange(next as (typeof PAGES)[number])}
      options={[
        { id: "clocks", label: "Clocks" },
        { id: "todos", label: "To-dos" },
      ]}
    />
  );
}

function TaskRow({ task, onOpen }: { task: CrmRecord; onOpen: () => void }) {
  const update = useUpdateRecord("tasks");
  const done = task.data.status !== "open";
  const due = text(task, "due_date");
  const overdue = !done && due && due < todayIso();
  const person = relationOf(task.data.person_id);
  const company = relationOf(task.data.company_id);
  const deal = relationOf(task.data.deal_id);
  return (
    <li className="flex items-start gap-3 border-b border-ky-divider px-6 py-3">
      <button
        type="button"
        aria-label={done ? "Reopen" : "Mark done"}
        onClick={() => update.mutate({ id: task.record_id, data: { status: done ? "open" : "done" } })}
        className={cn(
          "mt-0.5 grid size-4 shrink-0 place-items-center rounded-[5px] border",
          done ? "border-ky-accent bg-ky-accent text-ky-on-solid" : "border-ky-hairline hover:bg-ky-hover",
        )}
      >
        {done ? <Check className="size-3" /> : null}
      </button>
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 flex-col gap-1 text-left">
        <span className={cn("text-[13px] text-ky-ink", done && "text-ky-ink-3 line-through")}>{String(task.data.title ?? "")}</span>
        <span className="flex flex-wrap items-center gap-2 text-[12px] text-ky-ink-3">
          {due ? overdue ? <Tag tone="clay">Due {formatDate(due)}</Tag> : <span className="tabular-nums">Due {formatDate(due)}</span> : <span>No due date</span>}
          {person ? <RecordChip type="person" id={person.id} name={person.label} /> : null}
          {company ? <RecordChip type="company" id={company.id} name={company.label} /> : null}
          {deal ? <RecordChip type="deal" id={deal.id} name={deal.label} /> : null}
        </span>
      </button>
      <MemberChip userId={text(task, "owner")} className="shrink-0" />
    </li>
  );
}

function FollowUpsPage() {
  const { params, update } = useQueryState();
  // Without a clock running, the to-dos are what is waiting; a page picked by hand always wins.
  const clocks = useRecords("followups", { filters: [{ field_id: "status", operator: "in", value: ["scheduled", "drafted", "asked"] }] });
  const picked = params.get("page");
  const page = readUrlState(params, "page", PAGES, clocks.rows.length ? "clocks" : "todos");
  const record = parseRecordParam(params.get("record"));
  if (!picked && clocks.isPending) return <PageLoading />;
  if (page === "clocks")
    return (
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <PageFrame title="Follow-ups" subtitle="Drafts wait in each customer's thread. Send is always yours." actions={<PageSwitch value={page} onChange={(next) => update({ page: next })} />}>
          <Clocks />
        </PageFrame>
        {record ? <RecordPanel type={record.type} id={record.id} onClose={() => update({ record: null })} /> : null}
      </div>
    );
  return <TodoList />;
}

function TodoList() {
  const { params, update } = useQueryState();
  const view = readUrlState(params, "view", VIEWS, "open");
  const baseFilters = useMemo(
    () => [view === "open" ? { field_id: "status", operator: "eq", value: "open" } : { field_id: "status", operator: "neq", value: "open" }],
    [view],
  );
  return (
    <ObjectPage
      key={view}
      entity="tasks"
      title={() => "Follow-ups"}
      singular={() => "Follow-up"}
      baseFilters={baseFilters}
      quickFilters={["owner"]}
      createFields={["title", "due_date", "owner", "person_id", "company_id", "deal_id"]}
      createDefaults={{ status: "open" }}
      emptyText={view === "open" ? "Nothing is waiting. Follow-ups you or your Automations add show up here." : "Nothing has been closed yet."}
      toolbarExtra={
        <>
        <PageSwitch value="todos" onChange={(next) => update({ page: next })} />
        <Segmented
          label="Follow-up view"
          value={view}
          onChange={(next) => update({ view: next === "open" ? null : next })}
          options={[
            { id: "open", label: "Open" },
            { id: "done", label: "Closed" },
          ]}
        />
        </>
      }
      renderBody={(rows) => (
        <ul>
          {rows.map((task) => {
            const person = relationOf(task.data.person_id);
            const company = relationOf(task.data.company_id);
            const deal = relationOf(task.data.deal_id);
            const target = person ? { type: "person" as const, id: person.id } : deal ? { type: "deal" as const, id: deal.id } : company ? { type: "company" as const, id: company.id } : null;
            return <TaskRow key={task.record_id} task={task} onOpen={() => target && update({ record: `${target.type}:${target.id}` }, "push")} />;
          })}
          {rows.length === 0 ? <li className="px-6 py-6 text-[13px] text-ky-ink-3">Nothing here.</li> : null}
        </ul>
      )}
    />
  );
}

export default function Page() {
  return (
    <Suspense fallback={<PageLoading />}>
      <FollowUpsPage />
    </Suspense>
  );
}
