import assert from "node:assert/strict";
import type { AccessDriver } from "./access.js";
import type { Frame } from "./screenshots.js";

export async function verifyDictation(
  { click, has, shown, shot }: AccessDriver,
  type: (text: string) => Promise<void>,
  frame: () => Frame,
) {
  await type("Notes:");
  const begin = () => click("Dictate", () => shown("A dictated draft") && has("Finish dictation"));
  await begin();
  assert(!has("Send"));
  await shot("dictation-listening");
  await click("Cancel dictation", () => has("Dictate") && !shown("A dictated draft"));
  assert.equal(frame().draft, "Notes:");
  await begin();
  await click("Finish dictation", () => frame().draft === "Notes: A dictated draft" && has("Send"));
  await shot("dictation-finished");
  await type("");
  await begin();
  await click("Account menu", () => has("Settings"));
  await click("Settings", () => has("Close settings"));
  await click("Close settings", () => has("Dictate") && !shown("A dictated draft"));
  assert.equal(frame().draft, "");
  await begin();
  await click("Scout", () => frame().connected && has("Dictate") && !shown("A dictated draft"));
  await click("Writer", () => frame().connected && shown("three headlines"));
  assert.equal(frame().draft, "");
}
