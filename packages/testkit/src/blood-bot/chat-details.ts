import type { AccessDriver } from "./access.js";

export async function verifyChatDetails({ click, has, shown, shot }: AccessDriver, suffix: string) {
  await click("Chat details", () => has("Bot settings") && has("New routine") && has("Wake"));
  await shot(`05-right${suffix}`);
  await click("New routine", () => shown("Time (America/New_York)"));
  await shot(`routine-zone${suffix}`);
  await click("Back", () => has("Bot settings"));
  await click("Shared with you", () => shown("No shared pages"));
  await shot(`shared-pages${suffix}`);
  await click("Back", () => has("Bot settings"));
  await click("Bot settings", () => shown("Own computer"));
  await shot(`06-bot-settings${suffix}`);
  await click("Instructions", () => has("Back") && has("Save"));
  await shot(`instructions${suffix}`);
  await click("Back", () => has("More actions"));
  await click("More actions", () => has("Export"));
  await shot(`07-actions${suffix}`);
  await click("Close panel", () => !has("Close panel"));
}
