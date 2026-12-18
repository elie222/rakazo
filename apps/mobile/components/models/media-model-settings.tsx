import { useLingui } from "@lingui/react/macro";
import type {
  MediaModelChoice,
  MediaModelRole,
  MediaModelsView,
  SettingsScope,
} from "@rakazo/contracts";
import { withConnectionName } from "@rakazo/contracts";
import type { DataTag, QueryKey } from "@tanstack/react-query";
import { View } from "react-native";
import { errorText } from "../../lib/api/user-error";
import type { ModelPickerRequest } from "../../lib/models/model-picker-selection";
import { useLiveModelPicker } from "../../lib/models/model-picker-selection";
import { queryClient, useSave } from "../../lib/query/query";
import type { SettingsTarget } from "../../lib/query/settings-target";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { RowMenuButton, rowMenuStyles } from "./model-role-settings";

const choiceKey = (choice: MediaModelChoice) =>
  JSON.stringify([choice.credentialId, choice.modelId]);

/** The image and video models bots use, shown only for media the member's own keys can make. */
export function MediaModelSettings({
  view,
  target,
  scope,
  readKey,
  openPicker,
  visible = true,
}: {
  view: MediaModelsView;
  target: SettingsTarget;
  scope: SettingsScope;
  /** The screen's read of `view`, which a save answers with the new one. */
  readKey: DataTag<QueryKey, MediaModelsView, Error>;
  openPicker: (request: ModelPickerRequest) => string;
  /** Keep the hook mounted while collapsed so an in-flight save cannot be overlapped on reopen. */
  visible?: boolean;
}) {
  const { t } = useLingui();
  const saving = useSave({
    target,
    save: (input: { role: MediaModelRole; choice: MediaModelChoice | null }, send) =>
      send("models/setMedia", {
        role: input.role,
        credentialId: input.choice?.credentialId ?? null,
        modelId: input.choice?.modelId ?? null,
        scope,
      }),
    onSaved: (next) => queryClient.setQueryData(readKey, next),
  });
  const roles = (
    [
      ["image", t`Image model`],
      ["video", t`Video model`],
    ] as const
  ).filter(([role]) => view[role].options.length > 0);
  function selectedChoice(role: MediaModelRole): MediaModelChoice | null {
    if (saving.pending && saving.input?.role === role) return saving.input.choice;
    return view[role].selected;
  }
  function selectedKey(role: MediaModelRole) {
    const choice = selectedChoice(role);
    return choice ? choiceKey(choice) : "";
  }
  const openMediaPicker = useLiveModelPicker(
    openPicker,
    ({ role, title }: { role: MediaModelRole; title: string }) => {
      const { options } = view[role];
      const shownKey = selectedKey(role);
      return {
        title,
        selectedKey: shownKey,
        choices: options.map((option) => ({
          key: choiceKey(option),
          label: withConnectionName(option.label, option.connectionLabel),
          modelLabel: option.label,
          providerLabel: option.connectionLabel,
          provider: option.provider,
          modelId: option.modelId,
        })),
        onSelect: (choice) => {
          const option = options.find((entry) => choiceKey(entry) === choice.key);
          if (option && choice.key !== shownKey)
            saving.run({
              role,
              choice: { credentialId: option.credentialId, modelId: option.modelId },
            });
        },
      };
    },
  );
  if (!visible || roles.length === 0) return null;
  return roles.map(([role, title]) => {
    const shownKey = selectedKey(role);
    const shown = shownKey
      ? view[role].options.find((option) => choiceKey(option) === shownKey)
      : undefined;
    const emptyLabel = view[role].usesMainModel ? t`Same as main model` : t`None`;
    const remove = () => {
      if (!saving.pending) saving.run({ role, choice: null });
    };
    return (
      <SettingsGroup
        key={role}
        accessibilityLabel={title}
        label={title}
        footer={
          saving.error && saving.input?.role === role
            ? errorText(saving.error, t`Could not save model`)
            : undefined
        }
      >
        {shown ? (
          <View style={rowMenuStyles.row}>
            <View style={rowMenuStyles.content}>
              <SettingsRow
                accessibilityRole="button"
                title={shown.label}
                detail={shown.connectionLabel}
                disabled={saving.pending}
                onPress={() => openMediaPicker({ role, title })}
                accessibilityActions={[{ name: "remove", label: t`Remove` }]}
                onAccessibilityAction={remove}
              />
            </View>
            <RowMenuButton
              title={shown.label}
              connection={shown.connectionLabel}
              actions={[
                {
                  id: "remove",
                  title: t`Remove`,
                  image: "minus.circle",
                  attributes: { destructive: true },
                },
              ]}
              disabled={saving.pending}
              onAction={remove}
            />
          </View>
        ) : (
          <SettingsRow
            accessibilityRole="button"
            title={emptyLabel}
            disabled={saving.pending}
            onPress={() => openMediaPicker({ role, title })}
          />
        )}
      </SettingsGroup>
    );
  });
}
