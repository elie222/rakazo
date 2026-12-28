import { useLingui } from "@lingui/react/macro";
import type { ApprovalMode } from "@rakazo/contracts";
import { awayModeChoices, effectiveAwayMode } from "@rakazo/core";
import type { ReactNode } from "react";
import { View } from "react-native";
import { native } from "../../lib/native/native";
import type { ApprovalSettings } from "../../lib/settings/approval-settings";
import { NativeSymbol } from "../native/native-symbol";
import { MenuPickerMenu } from "../ui/menu-picker";
import { SettingsRow } from "./settings-group";

/** The approval mode as a settings row; tapping opens a native menu with the current mode checked. */
export function ApprovalModeRow({
  approvals,
  disabled = false,
  leading,
  awayLeading,
}: {
  approvals: ApprovalSettings;
  disabled?: boolean;
  leading?: ReactNode;
  awayLeading?: ReactNode;
}) {
  const { t } = useLingui();
  const { settings, pending, loadError } = approvals;
  const modeLabels: Record<ApprovalMode, string> = {
    never: t`Never ask`,
    auto: t`Auto`,
    ask: t`Ask`,
  };
  const choices: { key: ApprovalMode; label: string }[] = [
    { key: "never", label: modeLabels.never },
    // Auto needs an approval model; it stays listed while chosen so the choice is visible.
    ...(settings?.checkerAvailable || settings?.mode === "auto"
      ? [{ key: "auto" as const, label: modeLabels.auto }]
      : []),
    { key: "ask", label: modeLabels.ask },
  ];
  const current = choices.find((choice) => choice.key === settings?.mode)?.label;
  const resolvedAway = settings ? effectiveAwayMode(settings.mode, settings.awayMode) : undefined;
  const awayChoices = settings
    ? awayModeChoices(settings.mode, settings.checkerAvailable, resolvedAway).map((key) => ({
        key,
        label: modeLabels[key],
      }))
    : [];
  const currentAway = awayChoices.find((choice) => choice.key === resolvedAway)?.label;
  const detail =
    settings?.mode === "auto" && !settings.checkerAvailable
      ? t`Add a model in Settings to use this.`
      : settings?.mode === "auto"
        ? t`A model approves routine actions and asks you about the rest.`
        : settings?.mode === "never" && resolvedAway !== "never"
          ? t`In your chats, asks only before purchases and the first use of your computer.`
          : settings?.mode === "never"
            ? t`Asks only before purchases and the first use of your computer. Only Block rules apply.`
            : settings?.mode === "ask"
              ? t`Asks before sending, spending or changing anything in your apps.`
              : undefined;
  const awayDetail = t`Routines, webhooks, and messages from others.`;
  const held = disabled || pending || !settings;
  // A failed read, first or on return, may leave the mode out of date, so offer to read it again.
  if (loadError) {
    return (
      <SettingsRow
        accessibilityRole="button"
        detail={loadError}
        disabled={disabled}
        leading={leading}
        onPress={approvals.retry}
        title={t`Approvals`}
        value={t`Retry`}
      />
    );
  }
  return (
    <>
      <MenuPickerMenu
        choices={choices}
        disabled={held}
        label={t`Approvals`}
        onChange={(key) => {
          const choice = choices.find((entry) => entry.key === key);
          if (choice) void approvals.setMode(choice.key);
        }}
        value={settings?.mode ?? ""}
      >
        <View>
          <SettingsRow
            accessible
            // Named explicitly, so the menu symbol isn't read out with the row.
            accessibilityHint={detail}
            accessibilityLabel={t`Approvals`}
            accessibilityRole="button"
            accessibilityState={{ disabled: held }}
            accessibilityValue={current ? { text: current } : undefined}
            detail={detail}
            dimmed={pending}
            leading={leading}
            title={t`Approvals`}
            trailing={
              <NativeSymbol
                android="chevron-expand"
                color={native.tertiaryLabel}
                ios="chevron.up.chevron.down"
                size={13}
              />
            }
            value={current}
          />
        </View>
      </MenuPickerMenu>
      {awayChoices.length > 0 ? (
        <MenuPickerMenu
          choices={awayChoices}
          disabled={held}
          label={t`When you’re away`}
          onChange={(key) => {
            const choice = awayChoices.find((entry) => entry.key === key);
            if (choice) void approvals.setAwayMode(choice.key);
          }}
          value={resolvedAway ?? ""}
        >
          <View>
            <SettingsRow
              accessible
              accessibilityHint={awayDetail}
              accessibilityLabel={t`When you’re away`}
              accessibilityRole="button"
              accessibilityState={{ disabled: held }}
              accessibilityValue={currentAway ? { text: currentAway } : undefined}
              detail={awayDetail}
              dimmed={pending}
              leading={awayLeading}
              title={t`When you’re away`}
              trailing={
                <NativeSymbol
                  android="chevron-expand"
                  color={native.tertiaryLabel}
                  ios="chevron.up.chevron.down"
                  size={13}
                />
              }
              value={currentAway}
            />
          </View>
        </MenuPickerMenu>
      ) : null}
    </>
  );
}

/** Opens the saved rules; shown only when there are some, since rules come from approval cards. */
export function ApprovalRulesRow({
  count,
  disabled = false,
  leading,
  onPress,
}: {
  count: number;
  disabled?: boolean;
  leading?: ReactNode;
  onPress: () => void;
}) {
  const { t } = useLingui();
  return (
    <SettingsRow
      accessibilityRole="button"
      chevron="right"
      disabled={disabled}
      leading={leading}
      onPress={onPress}
      title={t`Rules`}
      value={String(count)}
    />
  );
}
