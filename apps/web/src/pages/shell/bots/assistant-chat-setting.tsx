import { Trans, useLingui } from "@lingui/react/macro";
import type { Bot, McpServer } from "@rakazo/contracts";
import { Field, FieldLabel, OptionSelect } from "@rakazo/ui-web";
import { useId, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { useAssistantChatConnections } from "../../../lib/bots/assistant-chat";
import { useSave } from "../../../lib/query/query";

type AssistantChatPatch = { externalChatId: string | null; externalChatRevision?: number };

export function canConfigureAssistantChat(
  bot: Bot,
  me: { userId: string; localAssistantChat?: boolean } | null,
) {
  return (
    me !== null &&
    me.userId === bot.ownerId &&
    Boolean(bot.externalChatId || (me.localAssistantChat && bot.conversationMode === "private"))
  );
}

export function AssistantChatSetting({
  bot,
  disabled,
  onSave,
}: {
  bot: Bot;
  disabled: boolean;
  onSave: (patch: AssistantChatPatch) => Promise<unknown>;
}) {
  const { t } = useLingui();
  const id = useId();
  const [selection, setSelection] = useState<McpServer | null>();
  const { choices, connected, checking } = useAssistantChatConnections(
    bot,
    bot.conversationMode === "private",
  );
  const save = useSave({
    save: onSave,
    failed: t`Could not update the assistant chat.`,
    onSaved: () => setSelection(undefined),
  });
  const bound = Boolean(bot.externalChatId);
  if (!bound && choices.length === 0) return null;
  const available =
    selection &&
    choices.some((server) => server.id === selection.id && server.revision === selection.revision);
  const selectedValue = connected ? `server:${connected.id}` : bound ? null : "model";

  return (
    <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
      <FieldLabel htmlFor={id} className="font-normal text-foreground">
        <Trans>Assistant chat</Trans>
      </FieldLabel>
      <OptionSelect
        id={id}
        className="w-fit max-w-2/3"
        value={selectedValue}
        placeholder={checking ? t`Checking connection…` : t`Disconnected`}
        options={[
          { value: "model", label: t`Use model` },
          ...choices.map((server) => ({ value: `server:${server.id}`, label: server.name })),
        ]}
        disabled={disabled || save.pending || checking}
        onValueChange={(value) => {
          if (value === selectedValue) return;
          setSelection(
            value === "model" ? null : choices.find((server) => `server:${server.id}` === value),
          );
        }}
      />
      {selection !== undefined ? (
        <ConfirmDialog
          variant="default"
          title={
            selection ? (
              <Trans>Connect {selection.name}?</Trans>
            ) : (
              <Trans>Use the bot's model?</Trans>
            )
          }
          description={
            selection ? (
              available ? (
                <Trans>Messages you type here will go to {selection.name}.</Trans>
              ) : (
                <Trans>This connection changed. Choose it again in the bot's settings.</Trans>
              )
            ) : (
              <Trans>New messages will use the bot's model settings.</Trans>
            )
          }
          confirmLabel={selection ? <Trans>Connect</Trans> : <Trans>Use model</Trans>}
          confirmDisabled={Boolean(selection && !available)}
          busy={save.pending}
          onCancel={() => setSelection(undefined)}
          onConfirm={() =>
            save.run(
              selection
                ? {
                    externalChatId: selection.id,
                    externalChatRevision: selection.revision,
                  }
                : { externalChatId: null },
            )
          }
        />
      ) : null}
    </Field>
  );
}
