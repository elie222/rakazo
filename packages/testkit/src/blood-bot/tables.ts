import assert from "node:assert/strict";
import type { ModelEmulatorStep } from "../model-emulator.js";
import type { AccessDriver } from "./access.js";

export async function verifyTables(
  driver: AccessDriver & { type(text: string): Promise<void>; inChat(text: string): boolean },
  steps: ModelEmulatorStep[],
  transcript: () => string[],
) {
  const { type, click, inChat, has, shot, send, wait } = driver;
  const table = [
    "## Workshop signups",
    "Here’s the latest count from Mail.",
    "",
    "| Workshop | Room | Capacity | Confirmed |",
    "| :--- | :---: | ---: | ---: |",
    "| **Paper marbling** | Cedar | 24 | 21 |",
    "| Printmaking | Oak | 18 | 15 |",
    "| Ink & watercolour | Birch | 12 | 12 |",
    "",
    "Three seats are still available for paper marbling.",
  ].join("\n");
  steps.push({ expect() {}, response: { type: "text", text: table } });
  await type("Show me the workshop signups in a table.");
  await click("Send", () => inChat("Three seats") && has("Send"));
  assert(transcript().includes("Paper marbling"));
  assert(transcript().includes("Confirmed"));
  assert(!inChat("---:"));
  await shot("table-light");
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => has("Create"));
  await shot("table-dark");
  send({ width: 820, height: 680 });
  await wait("narrow table", () => true);
  await shot("table-narrow");
  const schedule = [
    "Workshop | Day | Start | End | Room | Seats",
    "--- | --- | --- | --- | --- | ---:",
    "Printmaking | Saturday | 10 AM | Noon | Oak | 3",
    "",
    "```",
    "A | B",
    "--- | ---",
    "```",
  ].join("\n");
  steps.push({ expect() {}, response: { type: "text", text: schedule } });
  await type("When is printmaking? Show the table syntax too.");
  await click("Send", () => inChat("Saturday") && has("Send"));
  assert(transcript().includes("Saturday"));
  assert(transcript().includes("--- | ---"));
  await shot("table-stacked");
}
