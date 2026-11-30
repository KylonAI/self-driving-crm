"use client";

import { Suspense, useMemo, useState } from "react";
import { toast } from "sonner";
import { PageFrame } from "@/components/crm/page-frame";
import { Segmented } from "@/components/crm/segmented";
import { EmptyState, InlineError, MemberChip, PageLoading, RecordChip, SkeletonRows, StateLabel } from "@/components/crm/ui";
import { ChangeChips, Evidence, GroupButtons, Quote } from "@/components/crm/self-driving";
import { Button } from "@/components/ui/button";
import { type CrmRecord, text, useCrmAction, useRecords, useResolveReview } from "@/lib/crm/client";
import { labeled, relativeTime } from "@/lib/crm/display";
import { REVIEW_KIND_OPTIONS, REVIEW_STATUS_OPTIONS } from "@/lib/crm/entities";
import { ENTITY_RECORD, useQueryState } from "@/lib/crm/url";
import { readUrlState } from "@/lib/url-state";
import { RecordPanel } from "@/components/crm/record-view";
import { parseRecordParam } from "@/lib/crm/url";

const VIEWS = ["open", "closed"] as const;

/** One message's deal changes as one item: the changes, the customer's words, where they came from, Apply all. */
function DealUpdateGroup({ items }: { items: CrmRecord[] }) {
  const first = items[0];
  const group = text(first, "change_group") ?? "";
  const open = first.data.status === "open";
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string[]>(() => items.map((item) => item.record_id));
  const action = useCrmAction();
  const changes = items.map((item) => ({ item_id: item.record_id, field: text(item, "field") ?? "", from: text(item, "from_value"), to: text(item, "proposed_value") }));
  const quotes = [...new Set(items.map((item) => text(item, "quote")).filter(Boolean))] as string[];
  const reasons = [...new Set(items.map((item) => text(item, "reason")).filter(Boolean))] as string[];
  return (
    <li className="flex flex-col gap-2 border-b border-ky-divider py-3">
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-ky-ink-3">
        <StateLabel state={labeled(REVIEW_KIND_OPTIONS, "deal_update")} plainClassName="text-[12px] text-ky-ink-2" />
        {!open ? <StateLabel state={labeled(REVIEW_STATUS_OPTIONS, first.data.status)} plainClassName="text-[12px]" /> : null}
        <span className="text-[13px] font-semibold text-ky-ink">{String(first.data.title ?? "")}</span>
      </div>
      {picking ? (
        <div className="flex flex-col gap-1">
          {changes.map((change) => (
            <label key={change.item_id} className="flex items-center gap-2 text-[13px] text-ky-ink">
              <input
                type="checkbox"
                checked={picked.includes(change.item_id)}
                onChange={(event) => setPicked((now) => (event.target.checked ? [...now, change.item_id] : now.filter((id) => id !== change.item_id)))}
              />
              <ChangeChips changes={[change]} />
            </label>
          ))}
        </div>
      ) : (
        <ChangeChips changes={changes} />
      )}
      {quotes.map((quote) => (
        <Quote key={quote} quote={quote} />
      ))}
      <Evidence source={text(first, "source")} sourceUrl={text(first, "source_url")} at={first.created_at ?? null} reason={reasons.join(" ")} dealId={text(first, "record_id")} />
      {!open && text(first, "resolved_by") ? <MemberChip userId={text(first, "resolved_by")} /> : null}
      {open ? (
        picking ? (
          <div className="flex gap-1.5">
            <Button
              size="sm"
              variant="soft"
              disabled={action.isPending || !picked.length}
              onClick={() =>
                action.mutate(
                  { path: `/api/review-items/groups/${encodeURIComponent(group)}/resolve`, body: { decision: "apply", item_ids: picked } },
                  { onError: (error) => toast.error(error.message), onSuccess: () => toast.success(`Applied ${picked.length}`) },
                )
              }
            >
              Apply {picked.length}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPicking(false)}>
              Cancel
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            <GroupButtons group={group} count={items.length} />
            {items.length > 1 ? (
              <Button size="sm" variant="ghost" onClick={() => setPicking(true)}>
                Pick
              </Button>
            ) : null}
          </div>
        )
      ) : null}
    </li>
  );
}

function ReviewPage() {
  const { params, update } = useQueryState();
  const view = readUrlState(params, "view", VIEWS, "open");
  const filters = useMemo(() => [view === "open" ? { field_id: "status", operator: "eq", value: "open" } : { field_id: "status", operator: "neq", value: "open" }], [view]);
  const items = useRecords("review_items", { filters, sorts: [{ field_id: "created_at", direction: "desc" }] });
  const resolve = useResolveReview();
  const record = parseRecordParam(params.get("record"));
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <PageFrame
        title="Review"
        subtitle="What the CRM was not sure about, grouped by the message that caused it: deal changes with the customer's words, two sources disagreeing on a value, possible duplicates. Approve the same kind of deal change 3 times in a row and it becomes a rule."
        actions={
          <Segmented
            label="Review view"
            value={view}
            onChange={(next) => update({ view: next === "open" ? null : next })}
            options={[
              { id: "open", label: "Open" },
              { id: "closed", label: "Closed" },
            ]}
          />
        }
      >
        {items.isError ? <InlineError message={items.error.message} /> : null}
        {items.isPending ? <SkeletonRows columns={4} /> : null}
        {!items.isPending && items.rows.length === 0 ? (
          <EmptyState title={view === "open" ? "Nothing to review. Conflicts and possible duplicates from your Automations show up here." : "Nothing has been resolved yet."} />
        ) : null}
        <ul className="flex flex-col border-t border-ky-hairline">
          {grouped(items.rows).map((entry) => {
            if (Array.isArray(entry)) return <DealUpdateGroup key={entry[0].record_id} items={entry} />;
            const item = entry;
            const entity = text(item, "entity");
            const type = entity ? ENTITY_RECORD[entity] : undefined;
            const recordId = text(item, "record_id");
            const open = item.data.status === "open";
            return (
              <li key={item.record_id} className="flex flex-col gap-2 border-b border-ky-divider py-3 min-[720px]:flex-row min-[720px]:items-start">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex flex-wrap items-center gap-2 text-[12px] text-ky-ink-3">
                    <StateLabel state={labeled(REVIEW_KIND_OPTIONS, item.data.kind)} plainClassName="text-[12px] text-ky-ink-2" />
                    {!open ? <StateLabel state={labeled(REVIEW_STATUS_OPTIONS, item.data.status)} plainClassName="text-[12px]" /> : null}
                    <span>{relativeTime(item.created_at)}</span>
                    {text(item, "source") ? <span>from {text(item, "source")}</span> : null}
                  </div>
                  <p className="text-[13px] font-semibold text-ky-ink">{String(item.data.title ?? "")}</p>
                  {text(item, "reason") ? <p className="text-[13px] leading-5 text-ky-ink-2">{text(item, "reason")}</p> : null}
                  <div className="flex flex-wrap items-center gap-2">
                    {type && recordId ? <RecordChip type={type} id={recordId} name="Open record" /> : null}
                    {!open && text(item, "resolved_by") ? <MemberChip userId={text(item, "resolved_by")} /> : null}
                  </div>
                </div>
                {open ? (
                  <div className="flex shrink-0 gap-1.5">
                    {text(item, "field") ? (
                      <Button
                        size="sm"
                        variant="soft"
                        disabled={resolve.isPending}
                        onClick={() => resolve.mutate({ id: item.record_id, decision: "accept" }, { onError: (error) => toast.error(error.message) })}
                      >
                        Accept
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={resolve.isPending}
                      onClick={() => resolve.mutate({ id: item.record_id, decision: "dismiss" }, { onError: (error) => toast.error(error.message) })}
                    >
                      {text(item, "field") ? "Keep current" : "Done"}
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
        {items.hasNextPage ? (
          <Button size="sm" variant="secondary" disabled={items.isFetchingNextPage} onClick={() => void items.fetchNextPage()}>
            Show more
          </Button>
        ) : null}
      </PageFrame>
      {record ? <RecordPanel type={record.type} id={record.id} onClose={() => update({ record: null })} /> : null}
    </div>
  );
}

/** Deal updates from one message become one entry; everything else stays one row per item. */
function grouped(rows: CrmRecord[]): Array<CrmRecord | CrmRecord[]> {
  const out: Array<CrmRecord | CrmRecord[]> = [];
  const groups = new Map<string, CrmRecord[]>();
  for (const row of rows) {
    const group = row.data.kind === "deal_update" ? text(row, "change_group") : null;
    if (!group) {
      out.push(row);
      continue;
    }
    const existing = groups.get(group);
    if (existing) existing.unshift(row);
    else {
      const list = [row];
      groups.set(group, list);
      out.push(list);
    }
  }
  return out;
}

export default function Page() {
  return (
    <Suspense fallback={<PageLoading />}>
      <ReviewPage />
    </Suspense>
  );
}
