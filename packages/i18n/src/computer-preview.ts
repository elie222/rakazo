import { i18n } from "@lingui/core";
import { t } from "@lingui/core/macro";
import type { ComputerStatus } from "@rakazo/contracts";
import { formatFileSize } from "@rakazo/core";

export function computerPreviewPlaceholder(
  state: string | undefined,
  booting: boolean,
  wakeAction: "open" | "takeControl" = "open",
) {
  if (state === "booting" || booting) return t`Booting live desktop…`;
  if (state === "running") return t`Connecting to the screen…`;
  if (state === "suspended")
    return wakeAction === "takeControl"
      ? t`Computer is asleep. Take control to wake it.`
      : t`Computer is asleep. Open it to wake.`;
  if (state === "error") return t`Computer failed to boot`;
  return t`Computer is stopped`;
}

export function backupLimitNotice(limit: NonNullable<ComputerStatus["backupLimit"]>) {
  const locale = i18n.locale || "en";
  const format = (n: number) =>
    limit.unit === "bytes" ? formatFileSize(n, locale, "limit") : n.toLocaleString(locale);
  const maximum = limit.maximum === undefined ? undefined : format(limit.maximum);
  const selected = limit.selected === undefined ? undefined : format(limit.selected);
  const reason = !maximum
    ? limit.unit === "files"
      ? t`Backup skipped. Reduce the number of files in the workspace.`
      : t`Backup skipped. Check for large files in the workspace.`
    : limit.unit === "files"
      ? t`Backup skipped. Reduce the workspace to ${maximum} files or fewer.`
      : t`Backup skipped. Reduce the workspace to ${maximum} or less.`;
  const size =
    selected && selected !== maximum
      ? limit.unit === "files"
        ? t`${selected} files selected`
        : t`${selected} selected`
      : undefined;
  const date =
    limit.lastSavedAt &&
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(limit.lastSavedAt),
    );
  return { reason, detail: [size, date && t`Last saved ${date}`].filter(Boolean).join(" · ") };
}
