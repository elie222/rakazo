import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelEmulatorStep } from "../model-emulator.js";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import type { solo } from "./solo.js";

export async function computerDemo(
  api: string,
  headers: Record<string, string>,
  steps: ModelEmulatorStep[],
  botId: string,
  ui: Parameters<typeof solo>[3],
) {
  const { click, type, shot, has, shown, inChat, wait, send } = ui;
  const boat = process.argv.includes("--boat");
  const uri = "https://blood-lang.org/";
  steps.push(
    {
      expect(req) {
        assert(req.tools?.some((t) => t.function.name === "computer_act"));
      },
      response: {
        type: "tool",
        name: "computer_act",
        id: "open-blood",
        arguments: {
          actions: [{ kind: "focus", application: "chromium", uri }],
          observe: false,
          settle_ms: 500,
        },
      },
    },
    {
      async expect(req) {
        const result = req.messages.findLast((m) => m.role === "tool");
        assert.equal(result?.tool_call_id, "open-blood");
        assert.equal(JSON.parse(String(result?.content)).completed, 1);
        // Focus completes before the remote browser paints the requested page.
        if (boat) await delay(3200);
      },
      response: {
        type: "tool",
        name: "request_takeover",
        id: "take-screen",
        arguments: { reason: "I opened the Blood website. You can take over from here." },
      },
    },
    {
      expect() {},
      response: { type: "text", text: "Thanks, I’ve got the computer back." },
    },
  );
  await type("Open blood-lang.org on your computer. I’ll take it from there.");
  await shot("08-open");
  const takeover = () => inChat("take over") && has("Take control") && has("I’m done");
  if (process.argv.includes("--never-ask")) {
    await click("Send", () => takeover() || has("Allow once"));
    assert(takeover() && !has("Allow once") && !inChat("Allow Computer"));
  } else {
    await click("Send", () => has("Allow once"));
    const snapshot = await rpc<{ run?: { status: string } }>(api, headers, "threads/get", {
      botId,
    });
    assert.equal(snapshot.run?.status, "waiting_input");
    await shot("09-permission");
    await click("Allow once", takeover);
  }
  await shot("10-opened");
  const machine = await rpc<{ kind: string; state: string }>(api, headers, "computer/status", {
    botId,
  });
  assert.equal(machine.kind, boat ? "boat" : "fake");
  assert.equal(machine.state, "running");
  if (!has("View computer")) await wait("inline desktop", () => has("View computer"));
  await shot("11-screen");
  await click("Take control", () => has("Hand back"));
  await shot("12-control");
  send({ remoteX: 121, remoteY: 552 });
  await wait("pointer submitted", () => shown("Updating…"));
  await wait("pointer result", () => has("Hand back"));
  await shot("13-click");
  await click("Scroll down", () => has("Hand back"));
  await shot("14-scroll");
  if (boat) {
    // Address bar on the disposable desktop's 16:10 Chromium window.
    send({ remoteX: 410, remoteY: 94 });
    await wait("address bar focus", () => shown("Updating…"));
    await wait("address bar ready", () => has("Hand back"));
    send({ field: "remote", text: "https://rakazo.com" });
    await wait("address", () => shown("https://rakazo.com"));
    await shot("14-type");
    await click("Type text", () => has("Hand back"));
    await shot("14-address");
    await click("Press Enter", () => has("Hand back"));
    await delay(2600);
    await click("Refresh screen", () => has("Hand back"));
    await shot("14-rakazo");
  }
  await click("Hand back", () => has("Take control"));
  await shot("15-released");
  await click("Back to chat", () => has("Send") && inChat("take over"));
  await shot("16-back");
  await click("I’m done", () => inChat("computer back") && !has("I’m done"));
  await shot("17-done");
}
