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

export function backupNotice(
  computer: Pick<ComputerStatus, "backupUnreadable" | "backupLimit"> | null | undefined,
) {
  if (computer?.backupUnreadable)
    return {
      summary: t`Backup skipped. Some workspace files couldn’t be read.`,
      start: t`Check file permissions before replacing this computer. Recent changes may be missing from the backup.`,
      prompt: t`Check which workspace files the backup cannot read. Report only file types and ownership, without showing private data. Suggest a safe fix. Ask before changing files, permissions or services.`,
    };
  const limit = computer?.backupLimit;
  if (!limit) return undefined;
  const { maximum, selected, unit } = limit;
  const excess = maximum !== undefined && selected !== undefined ? selected - maximum : 0;
  const archives = limit.groups?.find((group) => group.kind === "archives");
  const archivesCoverExcess = Boolean(archives && excess > 0 && archives[unit] >= excess);
  const locale = i18n.locale || "en";

  if (unit === "files") {
    if (excess > 0 && selected !== undefined && maximum !== undefined) {
      const used = selected.toLocaleString(locale);
      const max = maximum.toLocaleString(locale);
      const excessCount = excess.toLocaleString(locale);
      return {
        summary: t`Backup skipped · ${used} / ${max} files`,
        start: archivesCoverExcess
          ? plural(excess, {
              one: "Remove at least # file, starting with old archives. Save a copy elsewhere first.",
              other:
                "Remove at least # files, starting with old archives. Save a copy elsewhere first.",
            })
          : plural(excess, {
              one: "Remove at least # file from the workspace. Save a copy elsewhere first.",
              other: "Remove at least # files from the workspace. Save a copy elsewhere first.",
            }),
        prompt: archivesCoverExcess
          ? t`Your workspace backup was skipped (${used} of ${max} files). Find where the most files are, starting with old archives, so we can remove at least ${excessCount}. Do not delete anything until I confirm.`
          : t`Your workspace backup was skipped (${used} of ${max} files). Find where the most files are in the workspace so we can remove at least ${excessCount}. Do not delete anything until I confirm.`,
      };
    }
    return {
      summary: t`Backup skipped. Too many files.`,
      start: t`Ask your bot to find files to move. Save a copy elsewhere first.`,
      prompt: t`Your workspace backup was skipped because there are too many files. Find where the most files are in the workspace and list what we can move or remove. Do not delete anything until I confirm.`,
    };
  }

  if (excess > 0 && selected !== undefined && maximum !== undefined) {
    const nbsp = (value: string) => value.replace(" ", "\u00a0");
    const used = nbsp(formatFileSize(selected, locale, "minimum"));
    const max = nbsp(formatFileSize(maximum, locale, "limit"));
    const size = nbsp(formatFileSize(excess, locale, "minimum"));
    return {
      summary: t`Backup skipped · ${used} / ${max}`,
      start: archivesCoverExcess
        ? t`Free at least ${size}, starting with old archives. Save a copy elsewhere first.`
        : t`Free at least ${size} from the workspace. Save a copy elsewhere first.`,
      prompt: archivesCoverExcess
        ? t`Your workspace backup was skipped (${used} of ${max} limit). List the largest files and old archives in the workspace so we can free at least ${size}. Do not delete anything until I confirm.`
        : t`Your workspace backup was skipped (${used} of ${max} limit). List the largest files and folders in the workspace so we can free at least ${size}. Do not delete anything until I confirm.`,
    };
  }

  return {
    summary: t`Backup skipped. Check for large files.`,
    start: t`Ask your bot to find files to move. Save a copy elsewhere first.`,
    prompt: t`Your workspace backup was skipped. Check the workspace for large files or folders we can move or remove, and list them before deleting anything.`,
  };
}
