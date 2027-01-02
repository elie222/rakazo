import { t } from "@lingui/core/macro";

/** Who made a skill edit; a member whose account is gone has no name. */
export function skillEditorName(edit: { editorName?: string }): string {
  return edit.editorName || t`Member`;
}
