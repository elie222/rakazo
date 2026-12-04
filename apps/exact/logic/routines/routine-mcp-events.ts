import type { RoutineWatch } from "@rakazo/contracts";
import {
  McpRoutineEventSchema,
  mcpEventLabel,
  readMcpEventArguments,
} from "@rakazo/core/routine-presets";
import type { Result, Sources } from "../../app.contract.d.ts";
import { Refusal, reply, rpc } from "../api/client.ts";

type Watch = Result<"routineEdit">["draft"]["watch"];
type EventField = Result<"routineMcpEvents">["events"][number]["fields"][number];

function fieldValue(field: EventField, value: unknown): string {
  if (typeof value === "string") {
    return field.choices.length > 0 ? `choice:${value}` : value;
  }
  return typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

function filterValue(edit: Watch["filterEdits"][number]): string | boolean | number {
  if (edit.kind === "choice") return edit.value.slice("choice:".length);
  if (edit.kind === "boolean") return edit.value === "true";
  if (edit.kind !== "number" && edit.kind !== "integer") return edit.value;
  const value = Number(edit.value);
  if (!Number.isFinite(value) || (edit.kind === "integer" && !Number.isInteger(value))) {
    throw new Refusal("Check the numeric event filters.");
  }
  return value;
}

function eventArguments(args: string, edits: Watch["filterEdits"]): Record<string, unknown> {
  const parsed = readMcpEventArguments(args);
  if (!parsed) throw new Refusal("Event filters must be a JSON object.");
  for (const edit of edits) {
    if (edit.value === "") delete parsed[edit.name];
    else
      Object.defineProperty(parsed, edit.name, {
        value: filterValue(edit),
        enumerable: true,
        configurable: true,
        writable: true,
      });
  }
  return parsed;
}

export function mcpWatchInput(
  watch: Watch,
  everyMinutes: number,
  saved: RoutineWatch | null,
): RoutineWatch {
  if (!watch.serverId) throw new Refusal("Choose an MCP server.");
  if (!watch.eventName) throw new Refusal("Choose an event.");
  const previous = saved?.kind === "mcp" ? saved.mcpEvent : undefined;
  if (
    previous &&
    watch.serverId === previous.serverId &&
    watch.eventName === previous.name &&
    watch.filterEdits.length === 0 &&
    watch.args === JSON.stringify(previous.arguments) &&
    everyMinutes === saved?.everyMinutes
  ) {
    return saved;
  }
  const parsed = McpRoutineEventSchema.safeParse({
    serverId: watch.serverId,
    name: watch.eventName,
    arguments: eventArguments(watch.args, watch.filterEdits),
  });
  if (!parsed.success) throw new Refusal("Check the MCP event filters.");
  return { kind: "mcp", everyMinutes, loud: false, mcpEvent: parsed.data };
}

export const routineMcpSources: Pick<
  Sources,
  "routineMcpServers" | "routineMcpEvents" | "routineMcpFilters" | "routineMcpJson"
> = {
  routineMcpServers: ([botId], store) => rpc(store, "routines/mcpEventServers", { botId }),

  routineMcpEvents: async ([botId, serverId], store) => {
    if (!serverId) return { serverId, events: [] };
    const events = await rpc(store, "routines/mcpEventTypes", { botId, serverId });
    return {
      serverId,
      events: events.map((event) => {
        const fields = (event.argumentFields ?? []).map((field) => ({
          name: field.name,
          label: mcpEventLabel(field),
          description: field.description ?? "",
          kind: field.choices?.length ? "choice" : field.type,
          required: event.requiredArguments.includes(field.name),
          choices: field.choices ?? [],
        }));
        return {
          name: event.name,
          label: mcpEventLabel(event),
          acceptsArguments: event.acceptsArguments,
          fields,
          requiredInJson: event.requiredArguments.filter(
            (name) => !fields.some((field) => field.name === name),
          ),
        };
      }),
    };
  },

  routineMcpFilters: ([fields, args]) => {
    const parsed = readMcpEventArguments(args);
    return {
      valid: parsed !== null,
      fields: fields.map((field) => ({
        name: field.name,
        value:
          parsed && Object.hasOwn(parsed, field.name) ? fieldValue(field, parsed[field.name]) : "",
      })),
    };
  },

  routineMcpJson: async ([watch]) => {
    let args = watch.args;
    const { error } = await reply(async () => {
      if (watch.filterEdits.length > 0) {
        args = JSON.stringify(eventArguments(watch.args, watch.filterEdits), null, 2);
      }
    });
    return { args, error };
  },
};
