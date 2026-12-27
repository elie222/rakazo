import { useLingui } from "@lingui/react/macro";
import { routineScriptLabels, tokenDifferenceLabel } from "@rakazo/i18n/routine-script";
import { useState } from "react";
import { Platform, Text, View } from "react-native";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import { useRoutineRuns } from "../../lib/routines/routine-runs";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { LoadFailure } from "../ui/load-failure";

export function RoutineScript({ routineId }: { routineId: string }) {
  const { t } = useLingui();
  const colors = useMobileTokens();
  const dateLocale = useDateLocale();
  const { script, scriptFailed, retry } = useRoutineRuns(routineId);
  const [expanded, setExpanded] = useState(false);
  if (scriptFailed)
    return (
      <LoadFailure
        message={t`Could not load run history`}
        actionLabel={t`Try again`}
        onRetry={retry}
      />
    );
  if (!script) return null;
  const { code, tokens } = script;
  const { last, rows } = routineScriptLabels(script, dateLocale);
  return (
    <>
      <SettingsGroup label={t`Script`} footer={last}>
        {code ? (
          <SettingsRow
            key="toggle"
            title={expanded ? t`Hide script` : t`Show script`}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded(!expanded)}
          />
        ) : null}
        {code === null || expanded ? (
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
        ) : null}
      </SettingsGroup>
      {tokens ? (
        <SettingsGroup label={t`Tokens per run`} footer={tokenDifferenceLabel(tokens)}>
          {rows.map(({ label, value, text }) => (
            <View key={label} style={{ gap: 6, padding: 16 }}>
              <View
                style={{
                  flexDirection: "row",
                  flexWrap: "wrap",
                  justifyContent: "space-between",
                  gap: 6,
                }}
              >
                <Text style={{ color: colors.foreground, fontSize: 15 }}>{label}</Text>
                <Text style={{ color: colors.mutedForeground, fontSize: 15 }}>{text}</Text>
              </View>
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
