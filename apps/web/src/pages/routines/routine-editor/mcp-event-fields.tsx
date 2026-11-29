import { useLingui } from "@lingui/react/macro";
import { humanizeToolName } from "@rakazo/core";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  OptionSelect,
  Textarea,
} from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useId } from "react";
import { useSpaceQueries } from "../../../lib/query/query";
import type { RoutineWatchDraft } from "../../../lib/routines/routine-draft";

export function McpEventFields({
  botId,
  watch,
  onChange,
}: {
  botId: string;
  watch: RoutineWatchDraft;
  onChange: (watch: RoutineWatchDraft) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const queries = useSpaceQueries();
  const servers = useQuery(queries.routines.mcpEventServers.queryOptions({ input: { botId } }));
  const serverId = watch.mcpServerId;
  const server = servers.data?.find((value) => value.id === serverId);
  const events = useQuery({
    ...queries.routines.mcpEventTypes.queryOptions({ input: { botId, serverId } }),
    enabled: Boolean(server),
    retry: false,
  });
  const event = events.data?.find((value) => value.name === watch.mcpEventName);
  const args = watch.args.trim();
  const showArguments = event && (event.acceptsArguments || (args !== "" && args !== "{}"));
  const argumentHint = event?.requiredArguments.length
    ? t`Required arguments (${event.requiredArguments.join(", ")})`
    : event?.argumentNames.length
      ? t`Available arguments (${event.argumentNames.join(", ")})`
      : null;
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
        ? t`This server has no events that support polling`
        : watch.mcpEventName && !event
          ? t`The saved MCP event is unavailable`
          : null;

  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor={`${id}-server`}>{t`MCP server`}</FieldLabel>
        <OptionSelect
          id={`${id}-server`}
          value={server?.id ?? null}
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
          <FieldLabel htmlFor={`${id}-event`}>{t`Event type`}</FieldLabel>
          <OptionSelect
            id={`${id}-event`}
            value={event?.name ?? null}
            options={(events.data ?? []).map(({ name, title }) => ({
              value: name,
              label: title?.trim() || humanizeToolName(name.replace(/[._-]+/g, " ")),
            }))}
            disabled={!events.data?.length}
            onValueChange={(mcpEventName) => onChange({ ...watch, mcpEventName, args: "{}" })}
          />
          {eventStatus ? <FieldDescription role="status">{eventStatus}</FieldDescription> : null}
        </Field>
      ) : null}
      {showArguments ? (
        <Field>
          <FieldLabel htmlFor={`${id}-args`}>{t`Event arguments (JSON)`}</FieldLabel>
          <Textarea
            id={`${id}-args`}
            aria-describedby={argumentHint ? `${id}-keys` : undefined}
            value={watch.args}
            onChange={(e) => onChange({ ...watch, args: e.target.value })}
            rows={2}
            className="font-mono text-body-sm"
          />
          {argumentHint ? (
            <FieldDescription id={`${id}-keys`}>{argumentHint}</FieldDescription>
          ) : null}
        </Field>
      ) : null}
    </FieldGroup>
  );
}
