import assert from "node:assert/strict";
import type { ModelEmulatorStep } from "../model-emulator.js";
import type { AccessDriver } from "./access.js";

export async function verifyRegion(
  {
    wait,
    click,
    has,
    shown,
    inChat,
    shot,
    frame,
    type,
  }: AccessDriver & {
    inChat(text: string): boolean;
    frame(): { connected: boolean; draft: string };
    type(text: string): Promise<void>;
  },
  steps: ModelEmulatorStep[],
  selections: () => number,
) {
  const pick = "Select screen region";
  const remove = "Remove screen selection";
  const ready = () => has(remove) && !shown("Select an area");
  await wait("sign in", () => has("Sign in with demo account"));
  await click("Sign in with demo account", () => has("Design") && frame().connected);
  await click("Writer", () => inChat("three headlines") && frame().connected);
  assert(!has(pick));
  await click("Design", () => has(pick));
  await click(pick, ready);
  const prompt = "What should I prepare for Friday?";
  await type(prompt);
  await shot("region-light");
  await click(remove, () => has(pick));
  assert.equal(frame().draft, prompt);
  await click(pick, ready);
  await click("Writer", () => inChat("three headlines") && frame().connected);
  assert(!has(remove));
  await click("Design", () => has(pick));
  assert.equal(frame().draft, prompt);
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => has(pick));
  await click(pick, ready);
  await shot("region-dark");
  assert.equal(selections(), 0);
  const reply = "Bring the launch checklist and your project notes.";
  steps.push({ expect() {}, response: { type: "text", text: reply } });
  await click("Send", () => inChat(reply) && has(pick) && has("Send"));
  assert.equal(selections(), 1);
  assert(has("screen-region.png"));
  await shot("region-sent");
}
