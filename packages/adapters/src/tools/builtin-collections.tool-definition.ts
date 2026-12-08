import type { ConnectorTool } from "@rakazo/adapter-kit";

export const collectionToolDefinitions: ConnectorTool[] = [
  {
    name: "collections",
    description:
      "List collections in this Space, or get one collection's schema and views by collection_id.",
    inputSchema: {
      type: "object",
      properties: {
        collection_id: {
          type: "string",
          description: "Optional collection id to fetch a single collection.",
        },
        include_archived: {
          type: "boolean",
          description: "Include archived collections when listing.",
        },
      },
    },
    readOnly: true,
  },
  {
    name: "collection_records",
    description: "List or search records in a collection.",
    inputSchema: {
      type: "object",
      properties: {
        collection_id: { type: "string", description: "Target collection id." },
        query: {
          type: "string",
          description: "Optional search text matching field values or keys.",
        },
        include_archived: { type: "boolean", description: "Include archived records." },
        limit: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["collection_id"],
    },
    readOnly: true,
  },
  {
    name: "save_collection",
    description:
      "Create a new collection or update an existing collection's name, fields, or views.",
    inputSchema: {
      type: "object",
      properties: {
        collection_id: { type: "string", description: "Existing collection id to update." },
        name: { type: "string", description: "Collection name." },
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
      },
    },
  },
  {
    name: "save_collection_records",
    description:
      "Create or update one or more records in a collection. Matching normalized keys updates and unarchives the existing record.",
    inputSchema: {
      type: "object",
      properties: {
        collection_id: { type: "string", description: "Target collection id." },
        records: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: {
            type: "object",
            properties: {
              record_id: { type: "string", description: "Optional existing record id." },
              values: { type: "object", description: "Field values by field id." },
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
      required: ["collection_id", "records"],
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
