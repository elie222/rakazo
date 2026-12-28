import type { AccessDriver } from "./access.js";

export async function verifyWorkspace(
  { click, has, shown, shot, send, wait }: AccessDriver,
  suffix: string,
) {
  await click("Lists", () => has("Trail checklist"));
  await click("Trail checklist", () => shown("Packed: Yes") && has("Edit Light jacket"));
  await shot(`lists${suffix}`);
  if (!suffix) {
    await click("Edit Light jacket", () => has("No"));
    await click("No", () => has("Yes"));
    await click("Choose Bag", () => has("Day pack"));
    await click("Day pack", () => has("Choose Weather"));
    await click("Choose Weather", () => has("Cold") && has("Rain"));
    await click("Cold", () => has("Apply choices"));
    await click("Rain", () => has("Apply choices"));
    await shot("record-options");
    await click("Apply choices", () => shown("Cold, Rain"));
    await shot("edit-record");
    await click("Save record", () => has("Edit Light jacket") && !shown("Packed: No"));
    await click("Back", () => has("Trail checklist"));
    await click(
      "Trail checklist",
      () =>
        has("Edit Light jacket") &&
        !shown("Packed: No") &&
        shown("Bag: Day pack") &&
        shown("Weather: Cold, Rain"),
    );
  }
  await click("Close workspace", () => !has("Close workspace"));
  if (suffix) return;
  await click("Account menu", () => has("Calendar"));
  await click("Calendar", () => shown("Pack for the hike") && has("Mark done"));
  await click("Mark done", () => has("Mark planned"));
  await shot("calendar");
  await click("New event", () => has("Create event"));
  send({ field: "event-title", text: "Check the route" });
  await wait("event title", () => shown("Check the route"));
  await shot("calendar-create");
  await click("Create event", () => has("Edit Check the route"));
  await click("Edit Check the route", () => has("Save changes"));
  send({ field: "event-title", text: "Check the trail map" });
  await wait("edited title", () => shown("Check the trail map"));
  await shot("calendar-edit");
  await click("Save changes", () => has("Edit Check the trail map"));
  await click("Next 30 days", () => shown("No events in this period"));
  await click("Previous 30 days", () => has("Mark planned") && has("Edit Check the trail map"));
  await click("Edit Check the trail map", () => has("Delete event"));
  await click("Delete event", () => has("Keep event"));
  await shot("calendar-delete");
  await click("Keep event", () => has("Save changes"));
  await click("Delete event", () => has("Keep event"));
  await click("Delete event", () => has("Mark planned") && !has("Edit Check the trail map"));
  await click("Close workspace", () => !has("Close workspace"));
  await click("Account menu", () => has("Mail"));
  await click("Mail", () => has("Unread") && has("Sent"));
  await click("Sent", () => has("Inbox") && shown("No messages"));
  await shot("mail-folders");
  await click("Compose", () => has("Review email"));
  for (const [field, text] of Object.entries({
    to: "trails@example.test",
    cc: "friends@example.test",
    subject: "Saturday hike",
    body: "Can we meet at the trailhead at nine?",
  })) {
    send({ field: `mail-${field}`, text });
    await wait(field, () => shown(text));
  }
  await shot("mail-compose");
  await click("Review email", () => has("Send email") && shown("friends@example.test"));
  await shot("mail-review");
  await click("Back to draft", () => has("Keep draft") && has("Review email"));
  await click("Keep draft", () => has("Continue draft"));
  await click("Continue draft", () => has("Review email") && shown("Saturday hike"));
  await click("Discard", () => has("Discard draft"));
  await click("Discard draft", () => has("Compose"));
  await click("Compose", () => has("Review email") && !shown("Saturday hike"));
  for (const [field, text] of Object.entries({
    to: "demo@example.test",
    subject: "Route confirmed",
    body: "Meet at the north trailhead.",
  })) {
    send({ field: `mail-${field}`, text });
    await wait(field, () => shown(text));
  }
  await click("Review email", () => has("Send email"));
  await click("Send email", () => has("Compose") && shown("Route confirmed"));
  await shot("mail-sent");
  await click("Close workspace", () => !has("Close workspace"));
}
