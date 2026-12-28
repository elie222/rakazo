import { setTimeout as delay } from "node:timers/promises";
import type { ModelEmulatorStep } from "../model-emulator.js";
import { rpc } from "../screenshots/ios-screenshot-seed.js";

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

export async function seedWorkspace(apiUrl: string, headers: Record<string, string>) {
  for (const feature of ["calendar", "mail"]) {
    await rpc(apiUrl, headers, "preferences/update", { labToggle: { feature, enabled: true } });
  }
  await rpc(apiUrl, headers, "calendar/createEntry", {
    title: "Pack for the hike",
    startsAt: new Date(Date.now() + 86400000).toISOString(),
  });
  const list = await rpc<{ id: string }>(apiUrl, headers, "collections/create", {
    name: "Trail checklist",
    fields: [
      { id: "title", name: "Item", type: "text", primary: true, required: true },
      { id: "packed", name: "Packed", type: "boolean" },
      {
        id: "bag",
        name: "Bag",
        type: "select",
        options: [
          { id: "day", label: "Day pack" },
          { id: "camp", label: "Camp bag" },
        ],
      },
      {
        id: "weather",
        name: "Weather",
        type: "multi_select",
        options: [
          { id: "cold", label: "Cold" },
          { id: "wet", label: "Rain" },
        ],
      },
      { id: "quantity", name: "Quantity", type: "number" },
      { id: "check", name: "Check by", type: "date" },
    ],
  });
  for (const title of ["Map", "Water", "Light jacket"]) {
    await rpc(apiUrl, headers, "collections/records/save", {
      collectionId: list.id,
      values: { title, packed: title !== "Light jacket", quantity: 1, check: "2028-04-01" },
    });
  }
}
