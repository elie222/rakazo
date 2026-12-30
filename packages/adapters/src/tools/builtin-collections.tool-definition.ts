import type { ConnectorTool } from "@rakazo/adapter-kit";

export const collectionToolDefinitions: ConnectorTool[] = [
  {
    name: "collections",
    description:
      "List collections in this Space, or get one collection's schema, views, and records by collection_id.",
    inputSchema: {
      type: "object",
      properties: {
        collection_id: {
          type: "string",
          description: "Optional collection id to fetch its schema, views, and records.",
        },
        query: {
          type: "string",
          description:
            "Optional search text matching record field values or keys (with collection_id).",
        },
        include_archived: {
          type: "boolean",
          description: "Include archived collections or records.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum records to return when collection_id is provided.",
        },
        summary: {
          type: "object",
          description:
            "Exact totals over every record, instead of records. Use it for any count, sum or average. A date group_by groups by month.",
          properties: {
            number_field: { type: "string", description: "Number field id to total." },
            group_by: { type: "string", description: "Field id to group by." },
            date_field: { type: "string", description: "Date field id that from and to filter." },
            from: { type: "string", description: "First day, YYYY-MM-DD." },
            to: { type: "string", description: "Last day, YYYY-MM-DD." },
          },
        },
      },
    },
    readOnly: true,
  },
  {
    name: "save_collection",
    description:
      "Create or update a collection's schema/views and/or upsert or archive its records in one call. Matching normalized keys updates and unarchives an existing record. For a tracker, CRM or planner the user will use themselves, create its collections first, then build a page on them with save_page.",
    inputSchema: {
      type: "object",
      properties: {
        collection_id: {
          type: "string",
          description: "Existing collection id to update or add records to.",
        },
        name: { type: "string", description: "Collection name (required when creating)." },
        icon: { type: "string", description: "Optional Lucide icon name." },
        fields: {
          type: "array",
          description:
            "Field definitions (id, name, type, optional options/targetCollectionId/primary).",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              type: {
                type: "string",
                enum: [
                  "text",
                  "number",
                  "select",
                  "multi_select",
                  "boolean",
                  "date",
                  "url",
                  "email",
                  "phone",
                  "relation",
                ],
              },
              required: { type: "boolean" },
              primary: { type: "boolean" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string" },
                    label: { type: "string" },
                    color: { type: "string" },
                  },
                  required: ["id", "label"],
                },
              },
              targetCollectionId: { type: "string" },
            },
            required: ["id", "name", "type"],
          },
        },
        views: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              name: { type: "string" },
              type: { type: "string", enum: ["table", "board", "calendar", "list"] },
              groupByFieldId: { type: "string" },
            },
            required: ["id", "name", "type"],
          },
        },
        records: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          description: "Optional records to create, update, or archive in this collection.",
          items: {
            type: "object",
            properties: {
              record_id: { type: "string", description: "Optional existing record id." },
              values: {
                type: "object",
                description:
                  "Field values by field id: numbers as numbers, dates as YYYY-MM-DD, links as arrays of record ids. null clears a field.",
              },
              starts_at: { type: "string", description: "Optional ISO-8601 start timestamp." },
              ends_at: { type: "string", description: "Optional ISO-8601 end timestamp." },
              all_day: { type: "boolean" },
              keys: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    kind: {
                      type: "string",
                      enum: ["email", "phone", "domain", "handle", "source"],
                    },
                    value: { type: "string" },
                  },
                  required: ["kind", "value"],
                },
              },
              relations: {
                type: "object",
                description: "Map of relation field id to target record ids.",
              },
              archived: { type: "boolean", description: "Set true to archive this record." },
            },
          },
        },
      },
    },
  },
  {
    name: "workspace_calendar",
    description:
      "Read the unified workspace calendar range or create, update, or delete ad-hoc calendar entries.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["range", "create", "update", "delete"],
          description: "Action to perform (default: range).",
        },
        from: { type: "string", description: "ISO-8601 range start (required for range)." },
        to: { type: "string", description: "ISO-8601 range end (required for range)." },
        include_cancelled: { type: "boolean" },
        record_id: { type: "string", description: "Entry record id (required for update/delete)." },
        title: { type: "string", description: "Entry title (required for create)." },
        starts_at: { type: "string", description: "ISO-8601 start timestamp." },
        ends_at: { type: "string", description: "Optional ISO-8601 end timestamp." },
        all_day: { type: "boolean" },
        notes: { type: "string" },
        status: { type: "string", enum: ["planned", "done", "cancelled"] },
      },
    },
  },
];
