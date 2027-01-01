import type { ContextMenuParams, MenuItemConstructorOptions, WebContents } from "electron";
import { clipboard } from "electron";
import { t } from "../i18n.js";

export function contextMenuTemplate(
  params: Pick<
    ContextMenuParams,
    "isEditable" | "selectionText" | "linkURL" | "editFlags" | "dictionarySuggestions"
  >,
  contents: Pick<WebContents, "replaceMisspelling">,
): MenuItemConstructorOptions[] {
  const { isEditable, selectionText, linkURL, editFlags, dictionarySuggestions } = params;
  const template: MenuItemConstructorOptions[] = [];
  if (isEditable && dictionarySuggestions.length > 0) {
    for (const word of dictionarySuggestions)
      template.push({ label: word, click: () => contents.replaceMisspelling(word) });
    template.push({ type: "separator" });
  }
  if (linkURL)
    template.push({ label: t("Copy Link Address"), click: () => clipboard.writeText(linkURL) });
  if (isEditable) template.push({ role: "cut", label: t("Cut"), enabled: editFlags.canCut });
  if (isEditable || selectionText.length > 0)
    template.push({ role: "copy", label: t("Copy"), enabled: editFlags.canCopy });
  if (isEditable) template.push({ role: "paste", label: t("Paste"), enabled: editFlags.canPaste });
  if (template.length) template.push({ type: "separator" });
  template.push({ role: "selectAll", label: t("Select All"), enabled: editFlags.canSelectAll });
  return template;
}
