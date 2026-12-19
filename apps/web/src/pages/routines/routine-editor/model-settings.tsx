import { Trans, useLingui } from "@lingui/react/macro";
import type { ModelCatalogEntry, ModelCredential } from "@rakazo/contracts";
import { credentialForModel, modelDefaultThinkingLevel, modelThinkingLevels } from "@rakazo/core";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  Checkbox,
  Field,
  FieldDescription,
  FieldLabel,
  OptionSelect,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
} from "@rakazo/ui-web";
import { SlidersHorizontal } from "lucide-react";
import { useEffect, useState } from "react";
import { connectedModelOptions, parseModelOptionKey } from "../../../lib/models/model-catalog";
import { rpc } from "../../../lib/query/rpc";
import type { RoutineDraftState } from "../../../lib/routines/routine-draft";
import { routineDraftEventTriggered } from "../../../lib/routines/routine-draft";

/** The advanced popover that picks a model and thinking level for this routine. */
export function RoutineModelSettings({
  draft,
  onChange,
  fieldId,
  messagingApp,
  computerOffered = false,
}: {
  draft: RoutineDraftState;
  onChange: (next: RoutineDraftState) => void;
  fieldId: string;
  /** The viewer owns the routine and its bot and has a computer paired. */
  messagingApp?: string;
  computerOffered?: boolean;
}) {
  const { t } = useLingui();
  const [credentials, setCredentials] = useState<ModelCredential[]>([]);
  const [catalog, setCatalog] = useState<ModelCatalogEntry[]>([]);
  useEffect(() => {
    void Promise.all([rpc.models.credentials(), rpc.models.list()])
      .then(([nextCredentials, nextCatalog]) => {
        setCredentials(nextCredentials);
        setCatalog(nextCatalog);
      })
      .catch(() => undefined);
  }, []);
  const modelOptions = connectedModelOptions(credentials, catalog);
  const selectedModel = draft.modelKey ? parseModelOptionKey(draft.modelKey) : null;
  const selectedEntry = selectedModel
    ? catalog.find(
        (entry) => entry.provider === selectedModel.provider && entry.id === selectedModel.modelId,
      )
    : undefined;
  const selectedCredential = credentialForModel(
    credentials,
    selectedModel?.provider,
    selectedModel?.modelId,
  );
  const thinkingOptions = modelThinkingLevels(
    selectedCredential,
    selectedEntry,
    selectedModel?.modelId,
  ).filter((level) => level !== "off");
  const defaultThinkingLevel = modelDefaultThinkingLevel(
    selectedCredential,
    selectedModel?.modelId,
    thinkingOptions,
  );

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            className="relative ml-auto text-muted-foreground"
            aria-label={t`Advanced`}
            title={t`Advanced`}
          />
        }
      >
        <SlidersHorizontal />
        {draft.modelKey || (!draft.watch && (draft.inChat || draft.useComputer)) ? (
          <span
            aria-hidden
            className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-muted-foreground"
          />
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="end" className="w-96 max-w-[calc(100vw-2rem)] space-y-5 p-4">
        <Field>
          <FieldLabel htmlFor={`${fieldId}-model`} className="font-normal text-muted-foreground">
            <Trans>Model</Trans>
          </FieldLabel>
          <OptionSelect
            id={`${fieldId}-model`}
            value={draft.modelKey}
            onValueChange={(modelKey) => onChange({ ...draft, modelKey, thinkingLevel: "" })}
            options={[
              { value: "", label: t`Bot's model` },
              ...(draft.modelKey && !modelOptions.some((option) => option.key === draft.modelKey)
                ? [{ value: draft.modelKey, label: selectedModel?.modelId ?? draft.modelKey }]
                : []),
              ...modelOptions.map((option) => ({ value: option.key, label: option.label })),
            ]}
          />
        </Field>

        {thinkingOptions.length ? (
          <Field>
            <FieldLabel
              htmlFor={`${fieldId}-thinking`}
              className="font-normal text-muted-foreground"
            >
              <Trans>Thinking</Trans>
            </FieldLabel>
            <OptionSelect
              id={`${fieldId}-thinking`}
              value={draft.thinkingLevel}
              onValueChange={(thinkingLevel) => onChange({ ...draft, thinkingLevel })}
              options={[
                { value: "", label: t`Default (${thinkingLevelLabel(defaultThinkingLevel)})` },
                ...thinkingOptions.map((level) => ({
                  value: level,
                  label: thinkingLevelLabel(level),
                })),
              ]}
            />
          </Field>
        ) : null}

        {messagingApp ? (
          <Field orientation="horizontal">
            <Switch
              id={`${fieldId}-messaging-app`}
              checked={draft.sendToMessagingApp ?? true}
              onCheckedChange={(sendToMessagingApp) => onChange({ ...draft, sendToMessagingApp })}
            />
            <FieldLabel
              htmlFor={`${fieldId}-messaging-app`}
              className="font-normal text-muted-foreground"
            >
              <Trans>Also send replies to {messagingApp}</Trans>
            </FieldLabel>
          </Field>
        ) : null}
        {draft.watch ? null : (
          <Field orientation="horizontal">
            <Switch
              id={`${fieldId}-in-chat`}
              checked={draft.inChat}
              // A run in the chat reads the whole conversation, so it never gets the computer.
              onCheckedChange={(inChat) =>
                onChange({ ...draft, inChat, useComputer: inChat ? false : draft.useComputer })
              }
            />
            <FieldLabel
              htmlFor={`${fieldId}-in-chat`}
              className="font-normal text-muted-foreground"
            >
              <Trans>Run in the chat</Trans>
            </FieldLabel>
          </Field>
        )}

        {computerOffered && draft.inChat && !draft.watch && !routineDraftEventTriggered(draft) ? (
          <FieldDescription>
            <Trans>
              A run in the chat reads the whole conversation, so it can't use your computer. Turn
              off Run in the chat to show Use my computer here.
            </Trans>
          </FieldDescription>
        ) : null}

        {!draft.useComputer ? (
          <Field orientation="horizontal">
            <Checkbox
              id={`${fieldId}-remember-items`}
              checked={Boolean(draft.rememberItems)}
              onCheckedChange={(rememberItems) => onChange({ ...draft, rememberItems })}
            />
            <FieldLabel
              htmlFor={`${fieldId}-remember-items`}
              className="font-normal text-muted-foreground"
            >
              <Trans>Remember reported and skipped items</Trans>
            </FieldLabel>
          </Field>
        ) : null}

        {computerOffered && !draft.watch && !draft.inChat && !routineDraftEventTriggered(draft) ? (
          <Field orientation="horizontal">
            <Switch
              id={`${fieldId}-computer`}
              checked={draft.useComputer}
              onCheckedChange={(useComputer) => onChange({ ...draft, useComputer })}
            />
            <FieldLabel
              htmlFor={`${fieldId}-computer`}
              className="font-normal text-muted-foreground"
            >
              <Trans>Use my computer</Trans>
            </FieldLabel>
          </Field>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}
