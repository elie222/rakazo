import { Trans, useLingui } from "@lingui/react/macro";
import type {
  AutomatedSenderPolicies,
  AutomatedSenderPolicyMode,
  Bot,
  ExternalConversation,
  ExternalConversationPolicy,
  TeamChatAccess,
} from "@rakazo/contracts";
import type { ListenMode } from "@rakazo/core";
import {
  AUTOMATED_SENDER_MODES,
  ambientValue,
  listenMode,
  roomAutomatedSenders,
  senderPolicy,
  withRollupHours,
  withSenderMode,
} from "@rakazo/core";
import {
  Button,
  Field,
  FieldLabel,
  FormActions,
  Input,
  OptionSelect,
  SectionHeading,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Textarea,
  toast,
} from "@rakazo/ui-web";
import { RotateCcw } from "lucide-react";
import { useId, useMemo, useRef, useState } from "react";
import { useSave } from "../../lib/query/query";
import type { RpcClient } from "../../lib/query/rpc";

export function ExternalConversationSettings({
  conversation,
  bots,
  botChoices,
  onSave,
}: {
  conversation: ExternalConversation;
  /** The Space's bots, to show what the chosen one does by default. */
  bots: Bot[];
  /** The bots this conversation can answer as; the picker shows only when there is a choice. */
  botChoices: Array<{ id: string; name: string }>;
  onSave: (
    policy: ExternalConversationPolicy,
    botId: string | undefined,
    client: RpcClient,
  ) => Promise<void>;
}) {
  const { t } = useLingui();
  const fieldId = useId();
  // Unset until picked, so a channel moved elsewhere meanwhile is not moved back on Save.
  const [botEdit, setBotId] = useState<string>();
  const botId = botEdit ?? conversation.botId;
  const [mode, setMode] = useState<ListenMode>(() =>
    listenMode(conversation.teamChatAmbientEnabled),
  );
  const [access, setAccess] = useState<TeamChatAccess>(conversation.teamChatAccess ?? "channel");
  const [rules, setRules] = useState<string | null>(conversation.teamChatRules || null);
  const [policies, setPolicies] = useState<AutomatedSenderPolicies>(
    conversation.automatedSenderPolicies,
  );
  // What each sender's hours field shows while it is being edited, so it can be
  // cleared and retyped; the field shows the policy again once it loses focus.
  const [hoursDrafts, setHoursDrafts] = useState<Record<string, string>>({});
  const save = useSave({
    save: (
      { policy, botId }: { policy: ExternalConversationPolicy; botId?: string; json: string },
      client,
    ) => onSave(policy, botId, client),
    // Only the draft the save carried is confirmed; one edited meanwhile stays unsaved.
    onSaved: (_, { json }) => {
      if (latestDraftJson.current === json) toast.success(t`Saved`);
    },
    failed: t`Could not save`,
  });
  // The draft this render would save; an edit made while a save is in flight
  // changes it, and that newer draft is still unsaved when the save lands.
  const draftJson = JSON.stringify({
    teamChatAmbientEnabled: ambientValue(mode),
    teamChatRules: rules,
    teamChatAccess: access,
    automatedSenderPolicies: policies,
    botId,
  });
  const latestDraftJson = useRef(draftJson);
  latestDraftJson.current = draftJson;
  const senders = useMemo(
    () => roomAutomatedSenders(policies, conversation.automatedSenders),
    [conversation.automatedSenders, policies],
  );
  const bot =
    bots.find((candidate) => candidate.id === botId) ??
    bots.find((candidate) => candidate.id === conversation.botId);
  if (!bot) return null;
  const botName = bot.name;
  const replyChoices: Array<{ value: ListenMode; label: string }> = [
    { value: "inherit", label: t`Same as ${botName}` },
    { value: "listen", label: t`Every message` },
    { value: "mentions", label: t`Mentions only` },
  ];
  const accessChoices: Array<{ value: TeamChatAccess; label: string }> = [
    { value: "channel", label: t`This room only` },
    { value: "knowledge", label: t`Bot knowledge` },
    { value: "knowledge_and_apps", label: t`Knowledge & apps` },
  ];
  const effectiveMode = (ambientValue(mode) ?? bot.teamChatAmbientEnabled) ? "listen" : "mentions";
  const senderModeLabels: Record<AutomatedSenderPolicyMode, string> = {
    ignore: t`Ignore`,
    rollup: t`Group updates`,
    action: t`Always act`,
    user: t`Treat like a person`,
  };

  function updatePolicies(update: (current: AutomatedSenderPolicies) => AutomatedSenderPolicies) {
    setPolicies(update);
  }

  return (
    <div data-testid="external-conversation-settings">
      <div className="mb-6">
        <SectionHeading as="h2" variant="heading" className="w-fit max-w-full truncate" dir="auto">
          {conversation.displayName || t`External conversation`}
        </SectionHeading>
        <p className="mt-1 truncate text-body-sm text-muted-foreground">
          {conversation.participantNames.join(", ")}
        </p>
      </div>

      {botChoices.length > 1 ? (
        <div className="mb-4 flex items-center justify-between gap-3">
          <span id={`${fieldId}-bot`} className="text-body text-foreground">
            <Trans>Bot</Trans>
          </span>
          <OptionSelect
            size="sm"
            aria-labelledby={`${fieldId}-bot`}
            value={botId}
            onValueChange={setBotId}
            className="w-fit max-w-[165px]"
            options={botChoices.map((choice) => ({ value: choice.id, label: choice.name }))}
          />
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        <span id={`${fieldId}-replies`} className="text-body text-foreground">
          <Trans>Replies to</Trans>
        </span>
        <Select
          value={mode}
          onValueChange={(next) => {
            if (!next) return;
            setMode(next as ListenMode);
          }}
          items={replyChoices}
        >
          <SelectTrigger size="sm" aria-labelledby={`${fieldId}-replies`}>
            <SelectValue>
              {replyChoices.find((choice) => choice.value === effectiveMode)?.label}
            </SelectValue>
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} align="end">
            <SelectGroup>
              {replyChoices.map((choice) => (
                <SelectItem key={choice.value} value={choice.value}>
                  {choice.label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between gap-3">
          <span id={`${fieldId}-access`} className="text-body text-foreground">
            <Trans>Others can use</Trans>
          </span>
          <Select
            value={access}
            onValueChange={(next) => {
              if (!next) return;
              setAccess(next as TeamChatAccess);
            }}
            items={accessChoices}
          >
            <SelectTrigger size="sm" aria-labelledby={`${fieldId}-access`}>
              <SelectValue>
                {accessChoices.find((choice) => choice.value === access)?.label}
              </SelectValue>
            </SelectTrigger>
            <SelectContent alignItemWithTrigger={false} align="end">
              <SelectGroup>
                {accessChoices.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        {access !== "channel" ? (
          <p className="mt-2 text-body-sm text-muted-foreground">
            {access === "knowledge" ? (
              <Trans>People in this room can read {botName}’s memory, skills, and pages.</Trans>
            ) : (
              <Trans>
                People in this room can read {botName}’s memory, skills, and pages, and use its
                connected apps.
              </Trans>
            )}
          </p>
        ) : null}
      </div>

      <Field className="mt-6">
        <div className="flex min-h-7 items-center justify-between gap-3">
          <FieldLabel htmlFor={`${fieldId}-rules`} className="font-normal text-muted-foreground">
            <Trans>Instructions for this room</Trans>
          </FieldLabel>
          {rules !== null ? (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={() => {
                setRules(null);
              }}
              className="shrink-0 text-muted-foreground"
            >
              <RotateCcw size={14} strokeWidth={1.8} />
              <Trans>Reset</Trans>
            </Button>
          ) : null}
        </div>
        <Textarea
          id={`${fieldId}-rules`}
          value={rules ?? ""}
          maxLength={4000}
          onChange={(event) => {
            // An emptied field follows the bot again, as its placeholder shows.
            setRules(event.target.value || null);
          }}
          placeholder={bot.teamChatRules || undefined}
          rows={6}
          className="min-h-36 resize-y"
        />
      </Field>

      {senders.length > 0 ? (
        <div className="mt-6 border-t border-border pt-5">
          <SectionHeading variant="label">
            <Trans>Automated senders</Trans>
          </SectionHeading>
          <div className="mt-2 divide-y divide-border">
            {senders.map((sender) => {
              const policy = senderPolicy(policies, sender);
              return (
                <div key={sender.id} className="py-3">
                  <div className="flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate text-body text-foreground">
                      {sender.name}
                    </span>
                    <OptionSelect<AutomatedSenderPolicyMode>
                      size="sm"
                      aria-label={t`${sender.name} handling`}
                      value={policy.mode}
                      onValueChange={(mode) =>
                        updatePolicies((current) => withSenderMode(current, sender, mode))
                      }
                      className="w-fit max-w-[165px]"
                      options={AUTOMATED_SENDER_MODES.map((value) => ({
                        value,
                        label: senderModeLabels[value],
                      }))}
                    />
                  </div>
                  {policy.mode === "rollup" ? (
                    <Field
                      orientation="horizontal"
                      className="mt-2 justify-end gap-2 text-label text-muted-foreground"
                    >
                      <FieldLabel
                        htmlFor={`${fieldId}-${sender.id}-rollup`}
                        className="flex-none text-label font-normal text-muted-foreground"
                      >
                        <Trans>Every</Trans>
                      </FieldLabel>
                      <Input
                        id={`${fieldId}-${sender.id}-rollup`}
                        aria-label={t`${sender.name} rollup hours`}
                        type="number"
                        min={1}
                        max={720}
                        value={hoursDrafts[sender.id] ?? policy.rollupHours ?? 6}
                        onChange={(event) => {
                          const { value } = event.target;
                          setHoursDrafts((current) => ({ ...current, [sender.id]: value }));
                          if (value.trim() === "" || !Number.isFinite(Number(value))) return;
                          updatePolicies((current) =>
                            withRollupHours(current, sender, Number(value)),
                          );
                        }}
                        onBlur={() => setHoursDrafts(({ [sender.id]: _, ...rest }) => rest)}
                        size="sm"
                        className="w-16 px-2 text-end"
                      />
                      <span>
                        <Trans>hours</Trans>
                      </span>
                    </Field>
                  ) : null}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
      <FormActions className="mt-6 min-h-10">
        <Button
          disabled={save.pending}
          onClick={() => {
            save.run({
              policy: {
                teamChatAmbientEnabled: ambientValue(mode),
                teamChatRules: rules,
                teamChatAccess: access,
                automatedSenderPolicies: policies,
              },
              botId: botEdit === conversation.botId ? undefined : botEdit,
              json: draftJson,
            });
          }}
        >
          {save.pending ? <Trans>Saving...</Trans> : <Trans>Save</Trans>}
        </Button>
      </FormActions>
    </div>
  );
}
