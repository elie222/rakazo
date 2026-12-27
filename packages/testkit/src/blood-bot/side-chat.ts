import assert from "node:assert/strict";
import { once } from "node:events";
import { deferred } from "@rakazo/core/test-async";
import type { ModelEmulatorStep } from "../model-emulator.js";
import type { AccessDriver } from "./access.js";

interface SideChatDriver extends AccessDriver {
  type(text: string): Promise<void>;
  inChat(text: string): boolean;
  frame(): { connected: boolean; draft: string };
}

export async function verifySideChat(
  { wait, click, has, type, inChat, shot, frame, shown }: SideChatDriver,
  steps: ModelEmulatorStep[],
  seedQuestion: () => Promise<() => Promise<void>>,
) {
  const main = "Which headline should we use?";
  const headline = "Launch day is here.";
  const question = "Who should review it?";
  const reply = "Ask the editorial team.";
  const receipt = `Side chat · ${question}`;
  const back = "Back to main chat";
  const start = "Start side chat";
  const turn = async (prompt: string, text: string) => {
    steps.push({ expect() {}, response: { type: "text", text } });
    await type(prompt);
    await click("Send", () => inChat(prompt.replace(/^\/btw /, "")) && inChat(text) && has("Send"));
  };
  const checkSide = () => {
    assert(!inChat(main) && !inChat(headline) && !inChat("three headlines"));
    assert(!has(receipt));
  };

  await wait("sign in", () => has("Sign in with demo account"));
  await click("Sign in with demo account", () => has("Writer") && frame().connected);
  await click("Writer", () => inChat("three headlines") && frame().connected);
  await turn(main, headline);
  await shot("01-main-chat");
  await click(start, () => has(back) && frame().connected && !inChat(headline));
  await type(question);
  const resume = "Continue side chat draft";
  await click(back, () => frame().connected && has(resume) && frame().draft === "");
  await click(resume, () => frame().connected && has(back) && frame().draft === question);
  steps.push({ expect() {}, response: { type: "text", text: reply } });
  await click("Send", () => inChat(question) && inChat(reply) && has("Send"));
  checkSide();
  await shot("02-side-chat");
  await click(back, () => has(start) && has(receipt) && frame().connected && inChat(headline));
  assert(inChat(main) && !inChat(reply));
  await shot("03-side-chat-receipt");
  await click(receipt, () => has(back) && frame().connected && inChat(question) && inChat(reply));
  checkSide();
  await shot("04-side-chat-reopened");

  const gate = deferred();
  steps.push({
    expect() {},
    response: {
      type: "stream",
      async *chunks(signal) {
        yield "Checking the calendar.";
        await Promise.race([gate.promise, once(signal, "abort")]);
        if (!signal.aborted) yield " Saturday works.";
      },
    },
  });
  await type("When is the team hike?");
  try {
    await click("Send", () => inChat("Checking the") && has("Stop"));
    const checkAnswer = await seedQuestion();
    await click(back, () => frame().connected && has(receipt) && inChat(main));
    assert(!has("Saturday"));
    await click(receipt, () => frame().connected && has("Saturday") && has("Stop"));
    await click("Saturday", () => has("✓  Saturday"));
    await click("Send answer", () => shown("Answered"));
    await checkAnswer();
  } finally {
    gate.resolve();
  }
  await wait("side reply", () => inChat("Saturday works.") && has("Send"));
  checkSide();
  await shot("05-side-chat-answer");
  await click(back, () => frame().connected && has(start) && inChat(main));
  const followup = "Who approves the copy?";
  await turn(`/btw ${followup}`, "The editor.");
  assert(has(back) && !inChat("/btw") && !inChat(question));
  await click(back, () => frame().connected && has(`Side chat · ${followup}`) && has(receipt));
  assert(!inChat("The editor.") && !inChat("/btw") && frame().draft === "");
  await shot("06-side-chat-links");
}
