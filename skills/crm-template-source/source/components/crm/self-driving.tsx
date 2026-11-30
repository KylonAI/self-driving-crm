"use client";

import { ArrowRight, Check, ExternalLink, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { RecordChip } from "@/components/crm/ui";
import { Button } from "@/components/ui/button";
import { useCrmAction, useSettings } from "@/lib/crm/client";
import { formatDate, formatMoney, relativeTime } from "@/lib/crm/display";
import type { Stage } from "@/lib/crm/presets";

/**
 * Pieces shared by the dashboard, the Review page and the deal page: how a proposed deal change reads,
 * the customer's quote with its source, and the buttons that decide a change group or a follow-up clock.
 */

export interface ChangeView {
  item_id?: string;
  field: string;
  from: string | null;
  to: string | null;
}

function stageName(stages: Stage[], id: string | null) {
  return stages.find((stage) => stage.id === id)?.label ?? id ?? "none";
}

/** "Stage: Demo → Proposal", "Close: Nov 27 → Dec 10", "+ Sam Ellis, CFO". */
export function changeLabel(change: ChangeView, stages: Stage[], currency = "USD"): string {
  if (change.field === "contact") {
    try {
      const contact = JSON.parse(change.to ?? "{}") as { name?: string; title?: string | null };
      return `+ ${contact.name ?? "new contact"}${contact.title ? `, ${contact.title}` : ""}`;
    } catch {
      return `+ ${change.to ?? "new contact"}`;
    }
  }
  if (change.field === "stage") return `Stage: ${stageName(stages, change.from)} → ${stageName(stages, change.to)}`;
  if (change.field === "close_date") return `Close: ${change.from ? formatDate(change.from) : "none"} → ${change.to ? formatDate(change.to) : "none"}`;
  if (change.field === "next_step_date") return `Next step by ${change.to ? formatDate(change.to) : "none"}`;
  if (change.field === "amount") return `Amount: ${change.from ? formatMoney(change.from, currency, true) : "none"} → ${change.to ? formatMoney(change.to, currency, true) : "none"}`;
  if (change.field === "next_step") return `Next step: ${change.to ?? "none"}`;
  if (change.field === "owner") return "New owner";
  return `${change.field.replace(/_/g, " ")}: ${change.to ?? "none"}`;
}

export function ChangeChips({ changes }: { changes: ChangeView[] }) {
  const settings = useSettings().data;
  const stages = settings?.deal_stages ?? [];
  if (!changes.length) return null;
  return (
    <div className="flex flex-wrap gap-1.5">
      {changes.map((change, index) => (
        <span key={change.item_id ?? index} className="inline-flex max-w-full items-center gap-1 rounded-[7px] border border-ky-hairline bg-ky-card px-1.5 py-0.5 text-[12px] text-ky-ink">
          {change.field === "contact" ? <UserPlus className="size-3 shrink-0 text-ky-ink-3" /> : <ArrowRight className="size-3 shrink-0 text-ky-ink-3" />}
          <span className="truncate">{changeLabel(change, stages, settings?.currency)}</span>
        </span>
      ))}
    </div>
  );
}

export function Quote({ quote }: { quote: string | null }) {
  if (!quote) return null;
  return <blockquote className="border-l-2 border-ky-hairline pl-2 text-[12.5px] leading-5 text-ky-ink-2 italic">“{quote}”</blockquote>;
}

export function Evidence({ source, sourceUrl, at, reason, dealId }: { source: string | null; sourceUrl: string | null; at: string | null; reason: string | null; dealId?: string | null }) {
  return (
    <div className="flex flex-col gap-1 text-[11.5px] text-ky-ink-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {[source, at ? relativeTime(at) : null].filter(Boolean).join(" · ")}
        {sourceUrl ? (
          <a href={sourceUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 underline-offset-2 hover:underline">
            open source <ExternalLink className="size-3" />
          </a>
        ) : null}
        {dealId ? <RecordChip type="deal" id={dealId} name="Open deal" /> : null}
      </div>
      {reason ? <span>{reason}</span> : null}
    </div>
  );
}

/** Apply all N / Keep as is for one change group. */
export function GroupButtons({ group, count }: { group: string; count: number }) {
  const action = useCrmAction();
  const resolve = (decision: "apply" | "dismiss") =>
    action.mutate(
      { path: `/api/review-items/groups/${encodeURIComponent(group)}/resolve`, body: { decision } },
      { onError: (error) => toast.error(error.message), onSuccess: () => toast.success(decision === "apply" ? "Applied" : "Kept as is") },
    );
  return (
    <div className="flex gap-1.5">
      <Button size="sm" variant="soft" disabled={action.isPending} onClick={() => resolve("apply")}>
        <Check />
        {count > 1 ? `Apply all ${count}` : "Apply"}
      </Button>
      <Button size="sm" variant="secondary" disabled={action.isPending} onClick={() => resolve("dismiss")}>
        Keep as is
      </Button>
    </div>
  );
}

/** Buttons on a follow-up clock. Sending always happens on the Draft Card in the customer's thread. */
export function ClockButtons({ id, status, compact = false }: { id: string; status: string; compact?: boolean }) {
  const action = useCrmAction();
  const run = (verb: "snooze" | "stop" | "keep" | "lose", done: string) =>
    action.mutate({ path: `/api/followups/${encodeURIComponent(id)}/${verb}`, body: verb === "snooze" ? { days: 3 } : {} }, { onError: (error) => toast.error(error.message), onSuccess: () => toast.success(done) });
  const size = compact ? "xs" : "sm";
  if (status === "asked")
    return (
      <div className="flex gap-1.5">
        <Button size={size} variant="soft" disabled={action.isPending} onClick={() => run("keep", "It will draft another nudge")}>
          Keep chasing
        </Button>
        <Button size={size} variant="secondary" disabled={action.isPending} onClick={() => run("lose", "Marked lost")}>
          Mark lost
        </Button>
      </div>
    );
  return (
    <div className="flex gap-1.5">
      <Button size={size} variant="secondary" disabled={action.isPending} onClick={() => run("snooze", "Snoozed 3 business days")}>
        Snooze 3 days
      </Button>
      <Button size={size} variant="ghost" disabled={action.isPending} onClick={() => run("stop", "Won't follow up on this deal")}>
        Don&apos;t follow up
      </Button>
    </div>
  );
}

export const REASON_LABEL: Record<string, string> = { quiet: "Quiet", promise: "Promise due", idle: "Idle in stage" };
