import assert from "node:assert/strict";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import type { AccessDriver } from "./access.js";

export async function verifyRoutineEdit(
  { wait, has, click, shot, shown, send }: AccessDriver,
  apiUrl: string,
  headers: Record<string, string>,
  botId: string,
) {
  const common = { botId, timezone: "America/New_York", active: false };
  const once = "Launch reminder";
  const recurring = "Morning review";
  await rpc(apiUrl, headers, "routines/create", {
    ...common,
    name: recurring,
    prompt: "Review the release notes.",
    crons: ["0 9 * * 1-5"],
    endsAt: "2081-05-05T22:00:00.000Z",
  });
  // Simulate a paused one-time routine originally scheduled in chat.
  await rpc(apiUrl, headers, "routines/create", {
    ...common,
    name: once,
    prompt: "Remind me to publish the guide.",
    crons: ["@once"],
  });
  const row = async (name: string) => {
    const routines = await rpc<
      { name: string; active: boolean; nextRunAt: string | null; endsAt: string | null }[]
    >(apiUrl, headers, "routines/list", { botId });
    const item = routines.find((r) => r.name === name);
    assert(item);
    return item;
  };
  const type = async (text: string, button: string) => {
    send({ field: "routine-date", text });
    await wait("edit date", () => has(button));
  };
  await wait("sign in", () => has("Sign in with demo account"));
  await click("Sign in with demo account", () => has("Scout"));
  await click("Scout", () => has("Chat details"));
  await click("Chat details", () => has(once) && has(`Open ${recurring}`));
  await click(once, () => shown("Run once (America/New_York)"));
  await type("2020-01-01 08:00", "Schedule run");
  await click("Schedule run", () => shown("Choose a future run time."));
  assert.equal((await row(once)).active, false);
  await type("2081-06-11 09:15", "Schedule run");
  await shot("routine-rearm");
  await click("Schedule run", () => has(`Open ${recurring}`));
  assert.equal((await row(once)).nextRunAt, "2081-06-11T13:15:00.000Z");
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => has(`Open ${recurring}`));
  await click(`Open ${recurring}`, () => shown("Ends on"));
  await type("2081-11-17", "Save");
  await shot("routine-end");
  await click("Save", () => has(`Open ${recurring}`));
  const moved = await row(recurring);
  assert.equal(moved.active, false);
  assert.equal(moved.endsAt, "2081-11-17T23:00:00.000Z");
  await click(`Open ${recurring}`, () => shown("Ends on"));
  await click("Remove end date", () => has("Save") && !has("Remove end date"));
  await click("Save", () => has(`Open ${recurring}`));
  assert.equal((await row(recurring)).endsAt, null);
}
