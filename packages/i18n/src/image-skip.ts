import { t } from "@lingui/core/macro";

export function imageSkipActionLabel(name: string): string {
  return t`Skip ${name} for the model`;
}

export function skippedImageLabel(name: string): string {
  return t`${name} will be skipped in future turns`;
}

export function imageSkipFailedLabel(): string {
  return t`Could not skip image`;
}
