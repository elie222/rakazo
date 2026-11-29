import { useLingui } from "@lingui/react/macro";
import type { McpEventArgumentField } from "@rakazo/contracts";
import { humanizeToolName } from "@rakazo/core";
import {
  Disclosure,
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  Input,
  OptionSelect,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import type { RoutineWatchDraft } from "../../../lib/routines/routine-draft";

export function useMcpEventCatalog(botId: string, watch: RoutineWatchDraft) {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const servers = useQuery({
    ...queries.routines.mcpEventServers.queryOptions({ input: { botId } }),
    enabled: watch.kind === "mcp",
  });
  const serverId = watch.mcpServerId;
  const server = servers.data?.find((value) => value.id === serverId);
  const events = useQuery({
    ...queries.routines.mcpEventTypes.queryOptions({ input: { botId, serverId } }),
    enabled: watch.kind === "mcp" && Boolean(server),
    retry: false,
  });
  const event = events.data?.find((value) => value.name === watch.mcpEventName);
  const serverStatus = servers.isError
    ? t`Could not load MCP servers`
    : servers.isPending
      ? t`Loading MCP servers…`
      : servers.data?.length === 0
        ? t`Assign an MCP server to this bot first`
        : serverId && !server
          ? t`The saved MCP server is unavailable`
          : null;
  const eventStatus = events.isError
    ? t`Could not load MCP events`
    : events.isPending
      ? t`Loading MCP events…`
      : events.data?.length === 0
        ? t`This server has no events Rakazo can watch`
        : watch.mcpEventName && !event
          ? t`The saved MCP event is unavailable`
          : null;

  return { servers, server, events, event, serverStatus, eventStatus };
}

function argumentsObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text.trim() || "{}");
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function mcpEventLabel(event: { name: string; title?: string }) {
  return event.title?.trim() || readableName(event.name);
}

function readableName(name: string) {
  return humanizeToolName(name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[._-]+/g, " "));
}

export function mcpFilterSummary(watch: RoutineWatchDraft, fields: McpEventArgumentField[] = []) {
  const args = argumentsObject(watch.args);
  if (!args) return null;
  const entries = Object.entries(args);
  const [first] = entries;
  const field = first && fields.find((item) => item.name === first[0]);
  return {
    count: entries.length,
    single:
      field && entries.length === 1 && typeof first[1] === "string" && first[1].length <= 48
        ? { label: field.title?.trim() || readableName(field.name), value: first[1] }
        : undefined,
  };
}

export function McpEventFields({
  catalog,
  watch,
  onChange,
}: {
  catalog: ReturnType<typeof useMcpEventCatalog>;
  watch: RoutineWatchDraft;
  onChange: (watch: RoutineWatchDraft) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const { servers, server, events, event, serverStatus, eventStatus } = catalog;
  const args = argumentsObject(watch.args);
  const fields = args ? (event?.argumentFields ?? []) : [];
  const requiredInJson = event?.requiredArguments.filter(
    (name) => !fields.some((field) => field.name === name),
  );
  const showAdvanced = event && (event.acceptsArguments || !args || Object.keys(args).length > 0);
  const setArgument = (name: string, value: string | number | boolean | undefined) => {
    const next = { ...args, [name]: value };
    if (value === undefined) delete next[name];
    onChange({ ...watch, args: JSON.stringify(next) });
  };

  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`${id}-server`}>{t`Source`}</FieldLabel>
        <OptionSelect
          id={`${id}-server`}
          value={server?.id ?? null}
          placeholder={t`Choose an MCP server`}
          options={(servers.data ?? []).map(({ id, name }) => ({ value: id, label: name }))}
          disabled={!servers.data?.length}
          onValueChange={(mcpServerId) =>
            onChange({ ...watch, mcpServerId, mcpEventName: "", args: "{}" })
          }
        />
        {serverStatus ? <FieldDescription role="status">{serverStatus}</FieldDescription> : null}
      </Field>
      {server ? (
        <Field>
          <FieldLabel htmlFor={`${id}-event`}>{t`Event`}</FieldLabel>
          <OptionSelect
            id={`${id}-event`}
            value={event?.name ?? null}
            placeholder={t`Choose an event`}
            options={(events.data ?? []).map(({ name, title }) => ({
              value: name,
              label: mcpEventLabel({ name, title }),
            }))}
            disabled={!events.data?.length}
            onValueChange={(mcpEventName) => onChange({ ...watch, mcpEventName, args: "{}" })}
          />
          {eventStatus ? <FieldDescription role="status">{eventStatus}</FieldDescription> : null}
        </Field>
      ) : null}
      {fields.map((field, index) => (
        <McpArgumentField
          key={field.name}
          id={`${id}-filter-${index}`}
          field={field}
          required={event?.requiredArguments.includes(field.name) ?? false}
          value={args && Object.hasOwn(args, field.name) ? args[field.name] : undefined}
          onChange={(value) => setArgument(field.name, value)}
        />
      ))}
      {showAdvanced ? (
        <Disclosure
          key={`${server?.id}/${event.name}`}
          summary={t`Advanced`}
          summaryClassName="text-body-sm text-muted-foreground"
        >
          <Field className="mt-2">
            <FieldLabel htmlFor={`${id}-args`}>{t`Event filters (JSON)`}</FieldLabel>
            <Textarea
              id={`${id}-args`}
              aria-describedby={requiredInJson?.length ? `${id}-required` : undefined}
              value={watch.args}
              onChange={(e) => onChange({ ...watch, args: e.target.value })}
              rows={3}
              className="font-mono text-body-sm"
            />
            {requiredInJson?.length ? (
              <FieldDescription id={`${id}-required`}>
                {t`Required fields: ${requiredInJson.join(", ")}`}
              </FieldDescription>
            ) : null}
          </Field>
        </Disclosure>
      ) : null}
    </FieldGroup>
  );
}

function McpArgumentField({
  id,
  field,
  required,
  value,
  onChange,
}: {
  id: string;
  field: McpEventArgumentField;
  required: boolean;
  value: unknown;
  onChange: (value: string | number | boolean | undefined) => void;
}) {
  const { t } = useLingui();
  const label = field.title?.trim() || readableName(field.name);
  const options =
    field.choices?.map((choice) => ({ label: choice, value: choice })) ??
    (field.type === "boolean"
      ? [
          { label: t`Yes`, value: true },
          { label: t`No`, value: false },
        ]
      : null);
  const selected = options?.findIndex((option) => option.value === value) ?? -1;
  const numeric = field.type === "number" || field.type === "integer";
  return (
    <Field>
      <FieldLabel htmlFor={id}>{required ? label : t`${label} (optional)`}</FieldLabel>
      {options ? (
        <OptionSelect
          id={id}
          value={
            selected < 0 ? (!required && value === undefined ? "any" : null) : String(selected)
          }
          required={required}
          placeholder={t`Choose a value`}
          options={[
            ...(!required ? [{ label: t`Any`, value: "any" }] : []),
            ...options.map((option, index) => ({ label: option.label, value: String(index) })),
          ]}
          onValueChange={(selection) => onChange(options[Number(selection)]?.value)}
        />
      ) : (
        <Input
          id={id}
          aria-required={required}
          aria-describedby={field.description ? `${id}-description` : undefined}
          type={numeric ? "number" : "text"}
          step={field.type === "number" ? "any" : undefined}
          value={
            numeric
              ? typeof value === "number"
                ? value
                : ""
              : typeof value === "string"
                ? value
                : ""
          }
          onChange={(e) =>
            onChange(
              e.target.value === "" ? undefined : numeric ? e.target.valueAsNumber : e.target.value,
            )
          }
        />
      )}
      {field.description ? (
        <FieldDescription id={`${id}-description`}>{field.description}</FieldDescription>
      ) : null}
    </Field>
  );
}
