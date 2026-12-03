import type { AppDefinition, EntityDefinition, FieldConfig, ManifestField } from "@/lib/app-definition/types";
import { type CrmEntitySpec, type CrmFieldSpec, CRM_ENTITIES, entitySpec } from "@/lib/crm/entities";

function fieldConfig(field: CrmFieldSpec): FieldConfig | undefined {
  switch (field.type) {
    case "select":
    case "multi_select":
      return { options: field.options ?? [] };
    case "user":
    case "multi_user":
      return { user_source: "workspace" };
    case "date":
      return { include_time: Boolean(field.includeTime), date_format: "YYYY-MM-DD" };
    case "currency":
      return { currency: "USD" };
    case "relation": {
      const target = field.relation ? entitySpec(field.relation) : undefined;
      return { relation_entity_id: field.relation, relation_label_field: target?.titleField ?? "name" };
    }
    default:
      return undefined;
  }
}

function manifestField(field: CrmFieldSpec): ManifestField {
  const config = fieldConfig(field);
  return {
    key: field.key,
    label: field.label,
    type: field.type,
    ...(field.description ? { description: field.description } : {}),
    ...(field.required ? { required: true } : {}),
    ...(field.readOnly ? { readOnly: true } : {}),
    sortable: field.type !== "json" && field.type !== "attachment",
    ...(field.width ? { width: field.width } : {}),
    ...(config ? { config } : {}),
  };
}

function entityDefinition(spec: CrmEntitySpec): EntityDefinition {
  const recordPath = `${spec.apiPath}/{${spec.recordIdParam}}`;
  return {
    id: spec.id,
    label: spec.label,
    pluralLabel: spec.pluralLabel,
    description: spec.description,
    titleField: spec.titleField,
    table: spec.table,
    createdAtColumn: "created_at",
    updatedAtColumn: "updated_at",
    recordIdParam: spec.recordIdParam,
    api: {
      list: spec.apiPath,
      get: recordPath,
      create: spec.apiPath,
      update: recordPath,
      ...(spec.noDelete ? {} : { delete: recordPath }),
    },
    listQueryParameters: [
      {
        name: "q",
        schema: { type: "string" },
        description: `Optional keyword search across ${spec.searchFields.join(", ")}.`,
      },
      {
        name: "filters",
        schema: { type: "string" },
        description:
          "Optional JSON array of { field_id, operator, value }. Operators: eq, neq, in (value is a non-empty array), contains, is_empty, is_not_empty, lt, lte, gt, gte. Relation fields filter by record id.",
      },
      {
        name: "sorts",
        schema: { type: "string" },
        description: "Optional JSON array of { field_id, direction } with direction asc or desc. Empty values sort last.",
      },
    ],
    fields: spec.fields.map(manifestField),
    relationships: spec.relationships,
  };
}

const error = (description: string) => ({
  description,
  content: { "application/json": { schema: { $ref: "#/components/schemas/CrmError" } } },
});

const intakeObject = (description: string) => ({ type: "object", additionalProperties: true, description });

export const appDefinition: AppDefinition = {
  dataViewer: { mode: "required" },
  app: {
    id: "replace_with_real_kylon_app_id",
    name: "CRM",
    description:
      "A blank CRM for B2B sales, VC deal flow, partnerships, recruiting or any relationship work. An Agent installs it with the bundled install-crm skill: asks the CRM type, brings in customer data the Room's Automations already hold, and helps each person connect their own email, calendar and meeting notes, with every sync writing through POST /api/intake.",
    version: "1.0.0",
    baseUrl: "https://replace-with-real-kylon-app-url.invalid",
    delegation: "live_human_turn",
  },
  entities: CRM_ENTITIES.map(entityDefinition),
  openapi: {
    tags: [{ name: "CRM", description: "Setup, intake and reports for the CRM." }],
    schemas: {
      CrmError: {
        type: "object",
        properties: { error: { type: "string" } },
        required: ["error"],
      },
      CrmStage: {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          kind: { type: "string", enum: ["open", "won", "lost"] },
        },
        required: ["id", "label", "kind"],
      },
      CrmSettings: {
        type: "object",
        properties: {
          crm_type: { type: ["string", "null"], enum: ["b2b", "vc", "partners", "recruiting", "other", null] },
          org_name: { type: ["string", "null"] },
          labels: { type: "object", additionalProperties: { type: "string" } },
          deal_stages: { type: "array", items: { $ref: "#/components/schemas/CrmStage" } },
          currency: { type: "string" },
          amount_label: { type: "string" },
          time_zone: { type: "string", description: "IANA zone used for weekly counts and follow-up draft times." },
          installed_at: { type: ["string", "null"], format: "date-time" },
        },
      },
      CrmIntakeOutcome: {
        type: ["object", "null"],
        properties: {
          id: { type: "string" },
          created: { type: "boolean" },
          filled: { type: "array", items: { type: "string" } },
          duplicate: { type: "boolean" },
        },
      },
      CrmRecordList: {
        type: "object",
        properties: {
          total: { type: "integer" },
          records: { type: "array", items: { $ref: "#/components/schemas/AppRecordResponse" } },
        },
      },
    },
    paths: {
      "/api/settings": {
        get: {
          tags: ["CRM"],
          summary: "Read CRM settings",
          description:
            "The CRM type, what each object is called, the deal stages (id, label, kind open/won/lost) and when it was installed. Read this before writing deals: deal.stage must be one of deal_stages[].id.",
          responses: {
            "200": { description: "Settings.", content: { "application/json": { schema: { $ref: "#/components/schemas/CrmSettings" } } } },
          },
        },
        patch: {
          tags: ["CRM"],
          summary: "Change CRM settings",
          description:
            "Partial update. Setting crm_type also resets labels and deal_stages to that type's preset unless the same call sends them. installed true records when the install finished. Existing records are never changed by this call.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    crm_type: { type: "string", enum: ["b2b", "vc", "partners", "recruiting", "other"] },
                    org_name: { type: "string" },
                    labels: { type: "object", additionalProperties: { type: "string" } },
                    deal_stages: { type: "array", items: { $ref: "#/components/schemas/CrmStage" } },
                    currency: { type: "string", description: "Three-letter currency code." },
                    time_zone: { type: "string", description: "IANA zone, such as America/Los_Angeles." },
                    installed: { type: "boolean", description: "true once the person confirmed the CRM type during install." },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Updated settings.", content: { "application/json": { schema: { $ref: "#/components/schemas/CrmSettings" } } } },
            "400": error("Invalid value, such as an unknown CRM type or a stage without a label."),
          },
        },
      },
      "/api/intake": {
        post: {
          tags: ["CRM"],
          summary: "Write customer data into the CRM",
          description:
            "The single write door for Automations, forms and Agents. Send any of company, person, account, deal, activity and task in one call. Companies match by domain (given, from website, or from the person's work email), else by exact name; people match by email. Existing records only get their empty fields filled; a different non-empty value becomes an open Review item instead of overwriting. An activity with the same source + source_ref is recorded once: a repeat returns duplicate=true and changes nothing, so retries and backfills are safe. A deal matched by name only fills its blanks directly: stage, amount, close date, next step and owner changes take the deal_changes path (a learned rule, else Review).",
          "x-side-effects": "Creates or updates companies, people, accounts, deals, activities and follow-ups; may open review items; writes audit rows.",
          "x-idempotency": "Activities are idempotent on source + source_ref. Companies and people are matched before creation.",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    source: { type: "string", description: "Who is sending this, such as the Automation's name. Required." },
                    source_ref: { type: "string", description: "The id of this item in the source system, such as a meeting or email id." },
                    company: intakeObject("Company fields (see the companies entity): name, domain, website, industry, country and so on."),
                    person: intakeObject("Person fields: name, email, title, phone, linkedin_url and so on."),
                    account: intakeObject("Account fields; name is required."),
                    deal: intakeObject("Deal fields; name is required. stage is a deal_stages id from GET /api/settings."),
                    activity: intakeObject("Activity fields; subject is required. kind: meeting, call, email, message, note, form or other. occurred_at is an ISO timestamp."),
                    task: intakeObject("Follow-up fields; title is required. due_date is YYYY-MM-DD; owner is a workspace member id."),
                    channel: { type: "string", enum: ["email", "call", "booking", "form", "other"], description: "Where this came from; names the kind of deal change, such as \"Stage from email\". Default other." },
                    deal_changes: {
                      type: "object",
                      description:
                        "Deal changes proposed from what the customer said, usually from the deal reader. Applied only when a learned rule covers that kind of change (three approvals in a row); otherwise one grouped Review item with the quote. Money, ownership and Lost always go to Review. Without deal_id the deal is the one in this call, else the person's or company's only open deal.",
                      properties: {
                        deal_id: { type: "string" },
                        channel: { type: "string", enum: ["email", "call", "booking", "form", "other"] },
                        quote: { type: "string", description: "The customer's sentence that caused the changes." },
                        source_url: { type: "string", description: "Link to the email or recap." },
                        changes: {
                          type: "array",
                          items: {
                            type: "object",
                            properties: {
                              field: { type: "string", enum: ["stage", "close_date", "amount", "next_step", "next_step_date", "owner", "contact"] },
                              to: { type: ["string", "number", "null"], description: "New value; stage is a deal_stages id, dates YYYY-MM-DD." },
                              name: { type: "string", description: "contact only" },
                              email: { type: "string", description: "contact only" },
                              title: { type: "string", description: "contact only" },
                              quote: { type: "string", description: "Sentence for this change when it differs from the set's quote." },
                            },
                            required: ["field"],
                          },
                        },
                      },
                      required: ["changes"],
                    },
                  },
                  required: ["source"],
                },
              },
            },
          },
          responses: {
            "200": {
              description: "What was matched, created or filled.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      company: { $ref: "#/components/schemas/CrmIntakeOutcome" },
                      person: { $ref: "#/components/schemas/CrmIntakeOutcome" },
                      account: { $ref: "#/components/schemas/CrmIntakeOutcome" },
                      deal: { $ref: "#/components/schemas/CrmIntakeOutcome" },
                      activity: { $ref: "#/components/schemas/CrmIntakeOutcome" },
                      task: { $ref: "#/components/schemas/CrmIntakeOutcome" },
                      review_items: { type: "array", items: { type: "string" } },
                      deal_changes: { type: ["object", "null"], additionalProperties: true, description: "{ deal_id, applied[], review_group, review_items[], skipped[] }" },
                    },
                  },
                },
              },
            },
            "400": error("Missing source, nothing to write, or an invalid field value."),
          },
        },
      },
      "/api/context/{entity_id}/{record_id}": {
        get: {
          tags: ["CRM"],
          summary: "Read a record with everything linked to it",
          description:
            "For companies, people, accounts and deals: the record, its linked people, deals, accounts, follow-ups, list memberships and up to 30 recent activities, plus the last 20 audit rows. Read this before contacting a customer or changing a record instead of making several calls.",
          parameters: [
            { name: "entity_id", in: "path", required: true, schema: { type: "string", enum: ["companies", "people", "accounts", "deals"] } },
            { name: "record_id", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: {
            "200": {
              description: "Record context.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      record: { $ref: "#/components/schemas/AppRecordResponse" },
                      related: { type: "object", additionalProperties: { $ref: "#/components/schemas/CrmRecordList" } },
                      audit: { type: "array", items: { type: "object", additionalProperties: true } },
                    },
                  },
                },
              },
            },
            "404": error("No such record."),
          },
        },
      },
      "/api/insights": {
        get: {
          tags: ["CRM"],
          summary: "Pipeline and activity report",
          description: "Deals per stage with amounts, twelve weeks of new deals, meetings, messages and new people, open deals per owner, and headline totals.",
          responses: { "200": { description: "Report.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/home": {
        get: {
          tags: ["CRM"],
          summary: "Home page data",
          description: "The caller's open follow-ups (scope=everyone for the whole team), recent activities, deals closing soon and sidebar counts.",
          parameters: [{ name: "scope", in: "query", required: false, schema: { type: "string", enum: ["mine", "everyone"] } }],
          responses: { "200": { description: "Home data.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/counts": {
        get: {
          tags: ["CRM"],
          summary: "Record counts",
          description: "How many companies, people, accounts, deals and activities exist, follow-ups due, open review items and Automations still to connect.",
          responses: { "200": { description: "Counts.", content: { "application/json": { schema: { type: "object", additionalProperties: { type: "integer" } } } } } },
        },
      },
      "/api/quality": {
        get: {
          tags: ["CRM"],
          summary: "Field completeness",
          description: "For companies, people, accounts and deals: total records and how many have each field filled, plus counts of likely duplicate names.",
          responses: { "200": { description: "Quality report.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/data-sources": {
        get: {
          tags: ["CRM"],
          summary: "Data sources and how fresh they are",
          description:
            "Read only. connected: every sync_sources record (one connected account or service, its owner, status, last sync, items, last error). written: per source and object, how many records landed in total and in the last 7 days and when the newest arrived, counted from the records themselves. crm_type tells which kinds of source this CRM should cover.",
          responses: { "200": { description: "{ crm_type, connected, written }.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/drive": {
        get: {
          tags: ["CRM"],
          summary: "Self-driving dashboard",
          description:
            "One read for the front page: takeover by week (agent decisions written straight in vs Review items sent to a person, Monday to Sunday in the CRM's time zone, from the audit log), learned rules, open deals with their last move and follow-up clock, Your turn (grouped deal updates, other Review items, drafted nudges, keep-chasing asks), Done by itself, the next 24 hours of clocks and the data sources.",
          responses: { "200": { description: "Dashboard data.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/deal-reader/context": {
        get: {
          tags: ["CRM"],
          summary: "Open deals for an email address",
          description: "For the deal reader: the person, up to five open deals of that person or their company (current stage, amount, dates, next step, owner) and the pipeline stages. No deals means skip the model call.",
          parameters: [{ name: "email", in: "query", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "{ person, deals, stages, time_zone }.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/review-items/groups/{group}/resolve": {
        post: {
          tags: ["CRM"],
          summary: "Decide a group of deal changes",
          description: "apply writes every open item of the change group (or only item_ids) into the deal with the quote in the audit log; the rest are closed as kept. dismiss keeps everything as is. Three approvals in a row of one kind of change make a rule.",
          "x-side-effects": "Updates the deal, may create a contact, closes the review items, writes audit rows.",
          parameters: [{ name: "group", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", properties: { decision: { type: "string", enum: ["apply", "dismiss"] }, item_ids: { type: "array", items: { type: "string" } } }, required: ["decision"] } } },
          },
          responses: {
            "200": { description: "{ change_group, items: [{ id, status }] }.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } },
            "409": error("Already decided."),
          },
        },
      },
      "/api/audit/{audit_id}/undo": {
        post: {
          tags: ["CRM"],
          summary: "Undo one deal change",
          description: "Reverts a deal change from the audit log (a rule's or a person's approval) and marks it undone, which also drops the rule for that kind of change. A value changed again since is left alone (409).",
          "x-side-effects": "Updates the deal or removes a contact it added; writes audit rows.",
          parameters: [{ name: "audit_id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "{ id, undone, deal_id }.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } },
            "409": error("Already undone, or changed again since."),
          },
        },
      },
      "/api/followups/refresh": {
        post: {
          tags: ["CRM"],
          summary: "One tick of the follow-up clock",
          description:
            "Settles every live clock (a reply, booking or teammate email stops it; the owner's email after a draft counts as the nudge sent), starts clocks for open deals that need one, and returns the clocks due now with the deal, person, email thread and recent activity. action ask means two nudges went unanswered. dry_run true computes the same answer and writes nothing.",
          "x-side-effects": "Creates and updates follow-up clocks unless dry_run.",
          requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { dry_run: { type: "boolean" } } } } } },
          responses: { "200": { description: "{ dry_run, checked_deals, changes, due }.", content: { "application/json": { schema: { type: "object", additionalProperties: true } } } } },
        },
      },
      "/api/followups/{followup_id}/{action}": {
        post: {
          tags: ["CRM"],
          summary: "Snooze, stop, keep chasing or mark lost",
          description: "A person's buttons on a clock. snooze { days } moves it out by business days; stop turns it off until something new happens on the deal; keep restarts after two nudges; lose moves the deal to the Lost stage.",
          "x-side-effects": "Updates the clock; lose also updates the deal.",
          parameters: [
            { name: "followup_id", in: "path", required: true, schema: { type: "string" } },
            { name: "action", in: "path", required: true, schema: { type: "string", enum: ["snooze", "stop", "keep", "lose"] } },
          ],
          requestBody: { required: false, content: { "application/json": { schema: { type: "object", properties: { days: { type: "integer" } } } } } },
          responses: { "200": { description: "The clock.", content: { "application/json": { schema: { $ref: "#/components/schemas/AppRecordResponse" } } } }, "409": error("The clock already stopped.") },
        },
      },
      "/api/review-items/{review_id}/resolve": {
        post: {
          tags: ["CRM"],
          summary: "Accept or dismiss a review item",
          description: "accept writes proposed_value into the field of the record the item is about, then closes it; dismiss only closes it.",
          "x-side-effects": "May update one record; closes the review item; writes audit rows.",
          parameters: [{ name: "review_id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: { "application/json": { schema: { type: "object", properties: { decision: { type: "string", enum: ["accept", "dismiss"] } }, required: ["decision"] } } },
          },
          responses: {
            "200": { description: "The closed item.", content: { "application/json": { schema: { $ref: "#/components/schemas/AppRecordResponse" } } } },
            "404": error("No such review item."),
            "409": error("Already resolved."),
          },
        },
      },
    },
  },
  automations: [],
};
