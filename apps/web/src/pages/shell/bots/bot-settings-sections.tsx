import { Trans, useLingui } from "@lingui/react/macro";
import type { ComputerMode, ConversationMode, ThinkingLevel } from "@rakazo/contracts";
import {
  BOT_COMPUTER_MODES,
  BOT_DESCRIPTION_MAX_LENGTH,
  BUILTIN_TOOL_NAMES,
} from "@rakazo/contracts";
import type { ChatModelChoice, ConnectableCliProvider } from "@rakazo/core";
import { thinkingLevelLabel } from "@rakazo/i18n/thinking-level";
import {
  Button,
  Field,
  FieldLabel,
  OptionSelect,
  SectionHeading,
  Switch,
  Textarea,
  Toggle,
} from "@rakazo/ui-web";
import { X } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { Suspense, useState } from "react";
import { ConfirmDialog } from "../../../components/ConfirmDialog";
import { ErrorBoundary, SectionLoadFailed } from "../../../components/ErrorBoundary";
import { lazyComponent } from "../../../lib/platform/preload-recovery";
import { ChatModelPicker } from "../chat/chat-model-picker";

export function ComputerModePicker({
  value,
  onChange,
}: {
  value: ComputerMode;
  onChange: (value: ComputerMode) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-2">
      {BOT_COMPUTER_MODES.map((mode) => (
        <Toggle
          key={mode}
          variant="outline"
          pressed={value === mode}
          onPressedChange={(pressed) => {
            if (pressed) onChange(mode);
          }}
          className="capitalize aria-pressed:border-foreground/40 aria-pressed:text-foreground"
        >
          {mode === "team" ? <Trans>Team</Trans> : <Trans>Private</Trans>}
        </Toggle>
      ))}
    </div>
  );
}

/** A panel section: its label, an optional control beside it, then its content. */
export function PanelSection({
  label,
  action,
  children,
}: {
  label: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section>
      <SectionHeading variant="label" className="mb-2 flex min-h-6 items-center justify-between">
        {label}
        {action}
      </SectionHeading>
      {children}
    </section>
  );
}

/** Rows of one card. */
export function SettingsCard({ children }: { children: ReactNode }) {
  return <div className="rounded-xl bg-muted/50 px-4 py-1">{children}</div>;
}

export function SwitchRow({
  id,
  label,
  checked,
  disabled,
  onChange,
}: {
  id: string;
  label: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
      <FieldLabel htmlFor={id} className="cursor-pointer font-normal text-foreground">
        {label}
      </FieldLabel>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onChange} />
    </Field>
  );
}

function humanizeTool(name: string) {
  const words = name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** The model row and, when the model offers levels, a thinking row under it. */
export function ModelRow({
  ids,
  containerRef,
  locked,
  choices,
  connectProviders,
  onConnectProvider,
  value,
  onModelChange,
  thinkingOptions,
  thinkingLevel,
  onThinkingLevelChange,
  disabled,
}: {
  ids: string;
  containerRef: RefObject<HTMLDivElement | null>;
  /** The model the Space runs every bot on, shown in place of the bot's own. */
  locked?: string;
  choices: readonly ChatModelChoice[];
  connectProviders?: readonly ConnectableCliProvider[];
  onConnectProvider?: (provider: string) => void;
  value: string;
  onModelChange: (key: string) => void;
  thinkingOptions: ThinkingLevel[];
  /** The level in use, the model's default while none is saved. */
  thinkingLevel: ThinkingLevel;
  onThinkingLevelChange: (level: string) => void;
  disabled?: boolean;
}) {
  return (
    <>
      <div ref={containerRef}>
        <ChatModelPicker
          id={`${ids}-model`}
          choices={choices}
          connectProviders={connectProviders}
          onConnectProvider={onConnectProvider}
          value={value}
          onChange={onModelChange}
          disabled={locked !== undefined || disabled}
          selectedLabel={locked}
        />
      </div>
      {thinkingOptions.length && locked === undefined ? (
        <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
          <FieldLabel htmlFor={`${ids}-thinking`} className="font-normal text-foreground">
            <Trans>Thinking</Trans>
          </FieldLabel>
          <OptionSelect
            id={`${ids}-thinking`}
            className="w-fit max-w-2/3"
            value={thinkingLevel}
            disabled={disabled}
            onValueChange={onThinkingLevelChange}
            options={thinkingOptions.map((level) => ({
              value: level,
              label: thinkingLevelLabel(level),
            }))}
          />
        </Field>
      ) : null}
    </>
  );
}

/** The voice that reads replies aloud. */
export function VoiceRow({
  ids,
  voices,
  voiceId,
  onVoiceIdChange,
  disabled,
}: {
  ids: string;
  voices: ReadonlyArray<{ id: string; label: string }>;
  voiceId: string;
  onVoiceIdChange: (voiceId: string) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  return (
    <Field orientation="horizontal" className="min-h-12 justify-between gap-3">
      <FieldLabel htmlFor={`${ids}-voice`} className="font-normal text-foreground">
        <Trans>Voice</Trans>
      </FieldLabel>
      <OptionSelect
        id={`${ids}-voice`}
        className="w-fit max-w-2/3"
        value={voiceId}
        disabled={disabled}
        onValueChange={onVoiceIdChange}
        options={[
          { value: "", label: t`Account default` },
          ...voices.map((voice) => ({ value: voice.id, label: voice.label })),
        ]}
      />
    </Field>
  );
}

/** Whether the Space shares one chat with the bot, or each member gets a private one. */
export function ConversationModeRow({
  ids,
  mode,
  disabled,
  onModeChange,
}: {
  ids: string;
  mode: ConversationMode;
  disabled: boolean;
  onModeChange: (mode: ConversationMode) => void;
}) {
  const { t } = useLingui();
  // A switch changes where every member's next message goes, so it is confirmed once here.
  const [confirming, setConfirming] = useState<ConversationMode | null>(null);
  return (
    <div className="py-2">
      <Field orientation="horizontal" className="min-h-10 justify-between gap-3">
        <FieldLabel htmlFor={`${ids}-conversations`} className="font-normal text-foreground">
          <Trans>Conversations</Trans>
        </FieldLabel>
        <OptionSelect
          id={`${ids}-conversations`}
          className="w-fit max-w-2/3"
          value={mode}
          disabled={disabled}
          onValueChange={(next) => {
            if (next !== mode) setConfirming(next);
          }}
          options={[
            { value: "shared", label: t`Shared` },
            { value: "private", label: t`Private per member` },
          ]}
        />
      </Field>
      {confirming ? (
        <ConfirmDialog
          variant="default"
          onCancel={() => setConfirming(null)}
          title={confirming === "private" ? t`Make chats private?` : t`Make chats shared?`}
          description={
            confirming === "private"
              ? t`Each member gets their own chat and computer.`
              : t`Private chats stay private.`
          }
          confirmLabel={confirming === "private" ? t`Make private` : t`Make shared`}
          onConfirm={() => {
            setConfirming(null);
            onModeChange(confirming);
          }}
        />
      ) : null}
    </div>
  );
}

export function DescriptionGroup({
  ids,
  description,
  onDescriptionChange,
  onCommit,
  disabled,
}: {
  ids: string;
  description: string;
  onDescriptionChange: (description: string) => void;
  /** Saves the description when the field loses focus. */
  onCommit: () => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  return (
    <PanelSection label={t`How other bots see it`}>
      <Textarea
        id={`${ids}-description`}
        aria-label={t`How other bots see it`}
        value={description}
        maxLength={BOT_DESCRIPTION_MAX_LENGTH}
        disabled={disabled}
        onChange={(e) => onDescriptionChange(e.target.value)}
        onBlur={onCommit}
        placeholder={t`What this bot is for`}
        rows={2}
        className="min-h-16 max-h-96 resize-none field-sizing-content"
      />
    </PanelSection>
  );
}

export function ToolsGroup({
  ids,
  disabledBuiltinTools,
  onDisable,
  onEnable,
  disabled,
}: {
  ids: string;
  disabledBuiltinTools: string[];
  onDisable: (name: string) => void;
  onEnable: (name: string) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  return (
    <PanelSection label={t`Tools`}>
      <section data-testid="bot-settings-tools">
        <div className="space-y-2 [&>*]:mt-0">
          <div>
            <OptionSelect
              id={`${ids}-disabled-tools`}
              aria-label={t`Disable a tool`}
              value=""
              disabled={disabled}
              onValueChange={(name) => {
                if (name) onDisable(name);
              }}
              options={[
                { value: "", label: t`Disable a tool` },
                ...BUILTIN_TOOL_NAMES.filter((name) => !disabledBuiltinTools.includes(name)).map(
                  (name) => ({ value: name, label: humanizeTool(name) }),
                ),
              ]}
            />
          </div>
          {disabledBuiltinTools.map((toolName) => (
            <div
              key={toolName}
              className="flex min-h-11 items-center justify-between gap-3 text-body"
            >
              <span>{humanizeTool(toolName)}</span>
              <Button
                id={`${ids}-disabled-${toolName}`}
                variant="ghost"
                size="icon-xs"
                aria-label={t`Enable ${humanizeTool(toolName)}`}
                title={t`Enable ${humanizeTool(toolName)}`}
                disabled={disabled}
                onClick={() => onEnable(toolName)}
              >
                <X className="size-4" />
              </Button>
            </div>
          ))}
        </div>
      </section>
    </PanelSection>
  );
}

const ApprovalRulesSettings = lazyComponent(() =>
  import("../../../components/settings/ApprovalRulesSettings").then(
    (module) => module.ApprovalRulesSettings,
  ),
);

export function PermissionsGroup({
  ids,
  rulesBotId,
  allowsUserComputer,
  onAllowsUserComputerChange,
  dailyCheckIns,
  canBePrimary,
  isPrimary,
  proactiveEnabled,
  onPrimaryChange,
  onProactiveChange,
  showDailyCheckIns,
  onDailyCheckInsChange,
  crossSpaceCommunication,
  showCrossSpaceCommunication,
  onCrossSpaceCommunicationChange,
  fleetManagement,
  onFleetManagementChange,
  disabled,
}: {
  ids: string;
  /** Left out while the settings are folded away. */
  rulesBotId?: string;
  allowsUserComputer: boolean;
  onAllowsUserComputerChange: (checked: boolean) => void;
  dailyCheckIns: boolean;
  canBePrimary?: boolean;
  isPrimary?: boolean;
  proactiveEnabled?: boolean;
  onPrimaryChange: (next: boolean) => void;
  onProactiveChange: (next: boolean) => void;
  showDailyCheckIns: boolean;
  onDailyCheckInsChange: (checked: boolean) => void;
  crossSpaceCommunication: boolean;
  showCrossSpaceCommunication: boolean;
  onCrossSpaceCommunicationChange: (checked: boolean) => void;
  fleetManagement: boolean;
  onFleetManagementChange: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const { t } = useLingui();
  return (
    <PanelSection label={t`Permissions`}>
      <SettingsCard>
        <SwitchRow
          id={`${ids}-use-computer`}
          label={<Trans>Use my computer</Trans>}
          checked={allowsUserComputer}
          disabled={disabled}
          onChange={onAllowsUserComputerChange}
        />
        {canBePrimary ? (
          <SwitchRow
            id={`${ids}-primary`}
            label={<Trans>Primary bot</Trans>}
            checked={isPrimary ?? false}
            disabled={disabled}
            onChange={onPrimaryChange}
          />
        ) : null}
        {isPrimary ? (
          <SwitchRow
            id={`${ids}-proactivity`}
            label={<Trans>Proactive suggestions</Trans>}
            checked={proactiveEnabled ?? false}
            disabled={disabled}
            onChange={onProactiveChange}
          />
        ) : null}
        {showDailyCheckIns ? (
          <SwitchRow
            id={`${ids}-daily-check-ins`}
            label={<Trans>Daily check-ins on unfinished work</Trans>}
            checked={dailyCheckIns}
            disabled={disabled}
            onChange={onDailyCheckInsChange}
          />
        ) : null}
        {showCrossSpaceCommunication ? (
          <SwitchRow
            id={`${ids}-cross-space`}
            label={<Trans>Allow cross-space bot communication</Trans>}
            checked={crossSpaceCommunication}
            disabled={disabled}
            onChange={onCrossSpaceCommunicationChange}
          />
        ) : null}
        <SwitchRow
          id={`${ids}-fleet-management`}
          label={<Trans>Manage other bots</Trans>}
          checked={fleetManagement}
          disabled={disabled}
          onChange={onFleetManagementChange}
        />
      </SettingsCard>
      {rulesBotId ? (
        <div className="mt-4">
          <ErrorBoundary fallback={<SectionLoadFailed />}>
            <Suspense fallback={null}>
              <ApprovalRulesSettings botId={rulesBotId} />
            </Suspense>
          </ErrorBoundary>
        </div>
      ) : null}
    </PanelSection>
  );
}
