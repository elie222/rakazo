import assert from "node:assert/strict";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import type { AccessDriver } from "./access.js";

export async function verifyChatDetails(
  { click, has, shown, shot, send, wait }: AccessDriver,
  suffix: string,
  apiUrl: string,
  headers: Record<string, string>,
) {
  await click("Chat details", () => has("Bot settings") && has("New routine") && has("Wake"));
  await shot(`05-right${suffix}`);
  await click("New routine", () => shown("Time (America/New_York)"));
  await shot(`routine-zone${suffix}`);
  await click("Repeat · Every day", () => has("Every Monday") && has("Interval"));
  await shot(`routine-options${suffix}`);
  if (suffix) {
    await click("Every Monday", () => has("Repeat · Every Monday"));
    for (const [field, text] of Object.entries({
      task: "Monday briefing",
      prompt: "Summarize the latest updates.",
    })) {
      send({ field: `routine-${field}`, text });
      await wait(field, () => shown(text));
    }
    await click("Active", () => has("Create routine"));
    await shot("routine-paused");
    await click("Create routine", () => has("Open Monday briefing"));
    const writer = (await rpc<{ id: string; name: string }[]>(apiUrl, headers, "bots/list")).find(
      (b) => b.name === "Writer",
    );
    assert(writer);
    const saved = await rpc<{ name: string; crons: string[]; active: boolean; timezone: string }[]>(
      apiUrl,
      headers,
      "routines/list",
      { botId: writer.id },
    );
    const monday = saved.find((row) => row.name === "Monday briefing");
    assert(monday);
    assert.equal(monday.active, false);
    assert.deepEqual(monday.crons, ["0 9 * * 1"]);
    assert.equal(monday.timezone, "America/New_York");
  } else {
    await click("Interval", () => has("Every 3 minutes"));
    await click("Every 3 minutes", () => has("15 minutes"));
    await click("15 minutes", () => has("Every 15 minutes"));
    await shot("routine-interval");
    await click("Repeat · Interval", () => has("Every day"));
    await click("Every day", () => has("Repeat · Every day"));
    await click("Back", () => has("Bot settings"));
  }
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
