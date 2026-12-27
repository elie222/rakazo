import { t } from "@lingui/core/macro";
import type { RoutineHistory } from "@rakazo/contracts";

/** How replaying a routine script compares with the run that wrote it. */
export function tokenDifferenceLabel({
  writing,
  replaying,
}: {
  writing: number;
  replaying: number;
}) {
  const percent = Math.round(Math.abs(replaying / writing - 1) * 100);
  if (!percent) return t`About the same number of tokens`;
  return replaying > writing ? t`${percent}% more tokens` : t`${percent}% fewer tokens`;
}

export function routineScriptLabels(
  { replay, tokens }: NonNullable<RoutineHistory["script"]>,
  locale: string,
) {
  const at = replay && new Date(replay.at).toLocaleString(locale);
  const outcome = replay?.replied ? t`Completed` : t`No reply`;
  const rows = tokens
    ? [
        { label: t`Writing script`, value: tokens.writing },
        { label: t`Average replay`, value: tokens.replaying },
      ].map(({ label, value }) => {
        const count = value.toLocaleString(locale);
        return { label, value, text: t`${count} tokens` };
      })
    : [];
  return { last: at ? t`Last replayed ${at} (${outcome})` : undefined, rows };
}
