import type { AccessDriver } from "./access.js";

export async function verifyOrganization(
  { click, has, send, wait, shot, shown }: AccessDriver,
  name: () => string,
  connected: () => boolean,
) {
  const createItem = async (label: string, field: string, value: string, submit: string) => {
    await click("Create", () => has(label));
    await click(label, () => has(submit));
    send({ field, text: value });
    await wait("item name", () => name() === value);
  };
  await createItem("New group chat", "group", "Briefing", "Create group");
  await click("Add Scout to the group", () => has("Remove Scout from the group"));
  await click("Add Writer to the group", () => has("Remove Writer from the group"));
  await shot("19-create-group");
  await click("Create group", () => has("Briefing") && has("Mention a bot") && connected());
  await shot("20-group-created");
  await createItem("New section", "organization", "Ideas", "Create section");
  await shot("21-create-section");
  await click("Create section", () => has("Ideas") && !has("Create section"));
  await createItem("New private space", "organization", "Playground", "Create space");
  await shot("22-create-space");
  await click("Create space", () => has("Playground") && shown("Create your first bot"));
  await shot("23-space-created");
}
