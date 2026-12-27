import { setTimeout as delay } from "node:timers/promises";
import type { ModelEmulatorStep } from "../model-emulator.js";

export const post =
  "Two bots. One group chat. Turn customer feedback into a release note without switching tabs.";
export const requests = ["Write a one-line launch post.", "Save it as launch.txt."];

// A fixed sequence for the local model. Both turns still run through the API and Pi.
export function demoSteps(): ModelEmulatorStep[] {
  return [
    {
      expect() {},
      response: {
        type: "stream",
        async *chunks(signal) {
          for (const word of post.split(/(?<= )/)) {
            if (signal.aborted) return;
            yield word;
            await delay(130);
          }
        },
      },
    },
    {
      expect() {},
      response: {
        type: "tool",
        name: "write_file",
        id: "save-launch",
        arguments: { path: "launch.txt", content: post },
      },
    },
    { expect() {}, response: { type: "text", text: "Saved the post to launch.txt." } },
  ];
}
