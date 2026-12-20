import { i18n } from "@lingui/core";
import { plural, t } from "@lingui/core/macro";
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
  const { maximum, selected, unit } = limit;
  if (maximum === undefined || selected === undefined || selected <= maximum) {
    return unit === "files"
      ? t`Backup skipped. Reduce the number of files in the workspace.`
      : t`Backup skipped. Check for large files in the workspace.`;
  }
  const excess = selected - maximum;
  if (unit === "files") {
    return plural(excess, {
      one: "Backup skipped. Move at least # file out of the workspace.",
      other: "Backup skipped. Move at least # files out of the workspace.",
    });
  }
  const size = formatFileSize(excess, i18n.locale || "en", "minimum");
  return limit.groups?.some((group) => group.kind === "archives" && group.bytes >= excess)
    ? t`Backup skipped. Move at least ${size} out of the workspace. Check archives first.`
    : t`Backup skipped. Move at least ${size} out of the workspace.`;
}
