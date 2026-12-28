import { useLingui } from "@lingui/react/macro";
import { CUSTOM_CALL_MODEL, useVoiceCallModel } from "@rakazo/chat-ui/voice-settings";
import type { VoiceModelInfo } from "@rakazo/contracts";
import { liveCallDisclosure } from "@rakazo/i18n/voice";
import { Button, Input, OptionSelect } from "@rakazo/ui-web";
import { useId } from "react";
import { SettingsRow } from "../../components/settings/SettingsRows";
import { isComposingKey } from "../shell/shell-shortcuts";

export function VoiceCallModelRow({
  models,
  server,
  value,
  disabled,
  onChange,
}: {
  models: VoiceModelInfo[];
  server?: string;
  value: string | null | undefined;
  disabled: boolean;
  onChange: (model: string) => void;
}) {
  const { t } = useLingui();
  const id = useId();
  const customInputId = useId();
  const callModel = useVoiceCallModel(models, value, onChange);

  return (
    <SettingsRow
      label={t`Call model`}
      labelFor={id}
      description={
        server && callModel.customOpen ? (
          <span className="wrap-anywhere">{liveCallDisclosure(server)}</span>
        ) : undefined
      }
      control={
        <div className="w-56">
          <OptionSelect
            id={id}
            value={callModel.selected}
            disabled={disabled}
            options={[
              ...models.map((model) => ({ value: model.id, label: model.label })),
              { value: CUSTOM_CALL_MODEL, label: t`Custom…` },
            ]}
            onValueChange={callModel.select}
          />
        </div>
      }
    >
      {callModel.customOpen ? (
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Input
            id={customInputId}
            aria-label={t`Call model ID`}
            className="w-56 max-w-full"
            value={callModel.draft}
            maxLength={64}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            placeholder={t`Model ID`}
            onChange={(event) => callModel.setDraft(event.target.value)}
            onBlur={server ? undefined : callModel.commitCustom}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || isComposingKey(event.nativeEvent)) return;
              event.preventDefault();
              if (server) callModel.commitCustom();
              else event.currentTarget.blur();
            }}
          />
          {server && callModel.changed ? (
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={callModel.commitCustom}
            >{t`Save call model`}</Button>
          ) : null}
        </div>
      ) : null}
    </SettingsRow>
  );
}
