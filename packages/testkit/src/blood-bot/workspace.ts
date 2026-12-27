interface WorkspaceDriver {
  click(button: string, match: () => boolean): Promise<void>;
  has(label: string): boolean;
  shown(text: string): boolean;
  shot(name: string): Promise<void>;
}
export async function verifyWorkspace(
  { click, has, shown, shot }: WorkspaceDriver,
  suffix: string,
) {
  await click("Lists", () => has("Trail checklist"));
  await click("Trail checklist", () => shown("Packed: Yes") && has("Edit Light jacket"));
  await shot(`lists${suffix}`);
  if (!suffix) {
    await click("Edit Light jacket", () => has("No"));
    await click("No", () => has("Yes"));
    await shot("edit-record");
    await click("Save record", () => has("Edit Light jacket") && !shown("Packed: No"));
    await click("Back", () => has("Trail checklist"));
    await click("Trail checklist", () => has("Edit Light jacket") && !shown("Packed: No"));
  }
  await click("Close workspace", () => !has("Close workspace"));
  if (suffix) return;
  await click("Account menu", () => has("Calendar"));
  await click("Calendar", () => shown("Pack for the hike") && has("Mark done"));
  await click("Mark done", () => has("Mark planned"));
  await shot("calendar");
  await click("Next 30 days", () => shown("No events in this period"));
  await click("Previous 30 days", () => has("Mark planned"));
  await click("Close workspace", () => !has("Close workspace"));
  await click("Account menu", () => has("Mail"));
  await click("Mail", () => has("Unread") && has("Sent"));
  await click("Sent", () => has("Inbox") && shown("No messages"));
  await shot("mail-folders");
  await click("Close workspace", () => !has("Close workspace"));
}
