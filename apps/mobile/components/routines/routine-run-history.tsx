import { useLingui } from "@lingui/react/macro";
import type { RoutineRun } from "@rakazo/contracts";
import { formatRoutineRunAt } from "@rakazo/core";
import { routineRunLateLabel, routineScriptRows, runStatusLabel } from "@rakazo/i18n/activity";
import { typeScale } from "@rakazo/ui-tokens";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Platform, Text } from "react-native";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useMobileTokens } from "../../lib/native/native";
import { routineRunDestination, useRoutineRuns } from "../../lib/routines/routine-runs";
import { RunErrorSheet, useRunError } from "../cards/run-error-sheet";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { LoadFailure } from "../ui/load-failure";
import { LoadingIndicator } from "../ui/loading-indicator";

export function RoutineRunHistory({
  routineId,
  botName,
}: {
  routineId: string;
  botName: string | undefined;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const tokens = useMobileTokens();
  const dateLocale = useDateLocale();
  const history = useRoutineRuns(routineId);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [errorDetails, setErrorDetails] = useState<string | null>(null);
  if (!history.runs) {
    if (!history.failed) return <LoadingIndicator />;
    return (
      <LoadFailure
        message={t`Could not load run history`}
        actionLabel={t`Try again`}
        onRetry={history.retry}
      />
    );
  }
  return (
    <>
      <SettingsGroup>
        {history.runs.length === 0 ? (
          <SettingsRow key="empty" title={t`No runs yet`} dimmed />
        ) : (
          history.runs.map((run) => {
            const destination = routineRunDestination(run, botName);
            const error = run.status === "failed" ? run.error : null;
            return (
              <RunRow
                key={run.id}
                run={run}
                error={error}
                onPress={
                  destination
                    ? () => router.push(destination)
                    : error
                      ? () => setErrorDetails(error)
                      : undefined
                }
              />
            );
          })
        )}
        {history.failed ? (
          <SettingsRow key="failed" title={t`Could not load run history`} dimmed />
        ) : null}
      </SettingsGroup>
      {history.hasOlder ? (
        <NativeActionButton
          label={t`Load older runs`}
          variant="text"
          prominence="secondary"
          busy={history.loadingOlder}
          onPress={history.loadOlder}
        />
      ) : null}
      {history.script ? (
        <SettingsGroup>
          <SettingsRow
            key="toggle"
            title={t`Saved script`}
            chevron={scriptOpen ? "down" : "right"}
            accessibilityState={{ expanded: scriptOpen }}
            onPress={() => setScriptOpen((open) => !open)}
          />
          {scriptOpen
            ? routineScriptRows(history.script, dateLocale).map(({ label, value }) => (
                <SettingsRow key={label} accessible title={label} value={value} />
              ))
            : null}
          {scriptOpen ? (
            <Text
              key="script"
              selectable
              style={{
                color: tokens.foreground,
                fontFamily: Platform.OS === "ios" ? "Menlo" : "monospace",
                ...typeScale.caption,
                padding: 16,
              }}
            >
              {history.script.code ?? t`Source withheld for privacy.`}
            </Text>
          ) : null}
        </SettingsGroup>
      ) : null}
      <RunErrorSheet details={errorDetails} onClose={() => setErrorDetails(null)} />
    </>
  );
}

function RunRow({
  run,
  error,
  onPress,
}: {
  run: RoutineRun;
  error: string | null;
  onPress: (() => void) | undefined;
}) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const failure = useRunError(error);
  const title = formatRoutineRunAt(run, dateLocale);
  return (
    <SettingsRow
      accessibilityRole={onPress ? "button" : undefined}
      title={title}
      detail={failure?.summary ?? routineRunLateLabel(run)}
      value={
        run.status !== "completed"
          ? runStatusLabel(run.status)
          : run.messageId
            ? undefined
            : t`No reply`
      }
      chevron={onPress ? "right" : undefined}
      onPress={onPress}
    />
  );
}
