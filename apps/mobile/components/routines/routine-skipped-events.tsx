import { useLingui } from "@lingui/react/macro";
import { formatHistoryTime } from "@rakazo/core";
import { useState } from "react";
import { useDateLocale } from "../../lib/i18n/i18n";
import { useSkippedEvents } from "../../lib/routines/routine-runs";
import { NativeActionButton } from "../native/native-action-button";
import { SettingsGroup, SettingsRow } from "../settings/settings-group";
import { LoadFailure } from "../ui/load-failure";

const PREVIEW_CHARS = 120;

/** Events that did not fit the routine's description; each opens to its whole saved text. */
export function RoutineSkippedEvents({ routineId }: { routineId: string }) {
  const { t } = useLingui();
  const dateLocale = useDateLocale();
  const skipped = useSkippedEvents(routineId);
  const [openId, setOpenId] = useState<string | null>(null);
  if (!skipped.events.length) {
    if (!skipped.failed) return null;
    return (
      <LoadFailure
        message={t`Could not load skipped events`}
        actionLabel={t`Try again`}
        onRetry={skipped.retry}
      />
    );
  }
  return (
    <>
      <SettingsGroup label={t`Skipped events`}>
        {skipped.events.map(({ id, at, text }) => {
          const open = id === openId;
          const long = text.length > PREVIEW_CHARS;
          return (
            <SettingsRow
              key={id}
              title={formatHistoryTime(at, dateLocale)}
              detail={long && !open ? `${text.slice(0, PREVIEW_CHARS)}…` : text}
              chevron={long ? (open ? "down" : "right") : undefined}
              accessibilityRole={long ? "button" : undefined}
              accessibilityState={long ? { expanded: open } : undefined}
              onPress={long ? () => setOpenId(open ? null : id) : undefined}
            />
          );
        })}
        {skipped.failed ? (
          <SettingsRow key="failed" title={t`Could not load skipped events`} dimmed />
        ) : null}
      </SettingsGroup>
      {skipped.hasOlder ? (
        <NativeActionButton
          label={t`Load older events`}
          variant="text"
          prominence="secondary"
          busy={skipped.loadingOlder}
          onPress={skipped.loadOlder}
        />
      ) : null}
    </>
  );
}
