// Preserve the Lingui IDs used by the original tagged messages.
export function modelRefreshMessage(affectedNames: string[]) {
  return affectedNames.length
    ? /* i18n */ {
        id: "jNtn0N",
        message: "Choose another model for {names}.",
        values: { names: affectedNames.join(", ") },
      }
    : /* i18n */ { id: "mmYVfA", message: "Saved." };
}

export function englishModelRefreshNotice(affectedNames: string[]) {
  const { message, values } = modelRefreshMessage(affectedNames);
  return values ? message.replace("{names}", () => values.names) : message;
}
