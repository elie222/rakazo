import { useLingui } from "@lingui/react/macro";
import { tokenDifferenceLabel } from "@rakazo/i18n/activity";
import { Platform, Text, View } from "react-native";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import { useRoutineRuns } from "../../lib/routines/routine-runs";
import { SettingsGroup } from "../settings/settings-group";

export function RoutineScript({ routineId }: { routineId: string }) {
  const { t } = useLingui();
  const colors = useMobileTokens();
  const dateLocale = useDateLocale();
  const { script } = useRoutineRuns(routineId);
  if (!script) return null;
  const { code, replayedAt, tokens } = script;
  const at = replayedAt && new Date(replayedAt).toLocaleString(dateLocale);
  return (
    <>
      <SettingsGroup label={t`Script`} footer={at ? t`Last replayed ${at}` : undefined}>
        <Text
          key="code"
          selectable
          style={{
            color: colors.foreground,
            fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
            fontSize: 13,
            lineHeight: 19,
            padding: 16,
          }}
        >
          {code ?? t`Source withheld for privacy.`}
        </Text>
      </SettingsGroup>
      {tokens ? (
        <SettingsGroup label={t`Tokens per run`} footer={tokenDifferenceLabel(tokens)}>
          {[
            { label: t`Writing script`, value: tokens.writing },
            { label: t`Replaying script`, value: tokens.replaying },
          ].map(({ label, value }) => (
            <View key={label} style={{ gap: 6, padding: 16 }}>
              <Text style={{ color: colors.foreground, fontSize: 15 }}>{label}</Text>
              <View
                style={{
                  height: 6,
                  borderRadius: 3,
                  width: `${(value / Math.max(tokens.writing, tokens.replaying)) * 100}%`,
                  backgroundColor: colors.foreground,
                }}
              />
            </View>
          ))}
        </SettingsGroup>
      ) : null}
    </>
  );
}
