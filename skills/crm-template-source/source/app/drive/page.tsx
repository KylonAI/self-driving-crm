"use client";

import { Suspense } from "react";
import { DriveBoard } from "@/components/crm/drive-board";
import { RecordPanel } from "@/components/crm/record-view";
import { PageLoading } from "@/components/crm/ui";
import { parseRecordParam, useQueryState } from "@/lib/crm/url";

function DrivePage() {
  const { params, update } = useQueryState();
  const record = parseRecordParam(params.get("record"));
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <DriveBoard />
      {record ? <RecordPanel type={record.type} id={record.id} onClose={() => update({ record: null })} /> : null}
    </div>
  );
}

export default function Page() {
  return (
    <Suspense fallback={<PageLoading />}>
      <DrivePage />
    </Suspense>
  );
}
