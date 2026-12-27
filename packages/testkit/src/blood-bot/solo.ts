import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { MailEmulator } from "../apps/mail.js";
import { hostOverMcp } from "../apps/mcp-host.js";
import { rpc } from "../screenshots/ios-screenshot-seed.js";

class ReadOnlyMail extends MailEmulator {
  override tools() {
    return super.tools().filter((tool) => tool.readOnly);
  }
}

export async function inbox() {
  const now = new Date();
  const mail = new ReadOnlyMail(
    {
      account: { name: "Demo", email: "demo@example.test" },
      labels: [],
      threads: [
        {
          key: "meetup",
          subject: "Workshop RSVPs",
          messages: [
            {
              from: "events@example.test",
              to: ["demo@example.test"],
              date: now.toISOString(),
              body: "Our paper marbling workshop is confirmed for Saturday at 2 PM in Cedar Studio. We have 18 guests and 24 seats. Please bring aprons.",
            },
          ],
        },
        {
          key: "update",
          subject: "Workshop RSVPs — update",
          messages: [
            {
              from: "events@example.test",
              to: ["demo@example.test"],
              date: now.toISOString(),
              body: "Three more people just confirmed for Saturday. Add them to the 18 already on the list. Room and time are unchanged.",
            },
          ],
        },
      ],
    },
    { now },
  );
  return { mail, host: await hostOverMcp(mail, randomUUID()) };
}

type Controls = {
  dir: string;
  click: (label: string, match: () => boolean) => Promise<void>;
  type: (value: string) => Promise<void>;
  shot: (name: string) => Promise<void>;
  has: (name: string) => boolean;
  shown: (value: string) => boolean;
  inChat: (value: string) => boolean;
  wait: (description: string, match: () => boolean) => Promise<void>;
  send: (action: Record<string, unknown>) => void;
  connected: () => boolean;
  name: () => string;
  buttons: () => string[];
  transcript: () => string[];
};

export async function solo(
  api: string,
  headers: Record<string, string>,
  mail: MailEmulator,
  ui: Controls,
) {
  const { dir, click, type, shot, has, shown, inChat, wait, send } = ui;
  const frames: string[] = [];
  async function capture(name: string, seconds = 1.4) {
    await shot(name);
    frames.push(`file '${name}.png'\nduration ${seconds}`);
  }
  const until = async (label: string, match: () => boolean) => {
    if (!match()) await wait(label, match);
  };
  await click("Sign in with demo account", () => has("Create") && shown("Create your first bot"));
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => has("Create"));
  await capture("01-start");
  await click("Create", () => has("New bot"));
  await capture("01-create");
  await click("New bot", () => has("Create bot"));
  for (const part of ["P", "Pi", "Pip", "Pipe", "Piper"]) {
    send({ field: "name", text: part });
    await wait("name", () => ui.name() === part);
    await capture(`02-name-${part}`, part === "Piper" ? 0.72 : 0.12);
  }
  await click("Create bot", () => has("Piper") && ui.connected() && has("Open computer"));
  await capture("03-created");
  const bot = (await rpc<{ id: string; name: string }[]>(api, headers, "bots/list")).find(
    (b) => b.name === "Piper",
  );
  assert(bot);
  const botId = bot.id;
  const grants = () => rpc<{ serverId: string }[]>(api, headers, "mcp/assignments/list", { botId });
  assert.equal((await grants()).length, 0);
  await click("Connected apps", () => has("Connect"));
  await capture("04-apps");
  await click("Connect", () => has("Disconnect") && shown("Connected to Piper"));
  assert.equal((await grants()).length, 1);
  await capture("05-connected");
  await click("Back to chat", () => has("Send") || has("Stop"));
  await until("intro", () => has("Send") && ui.transcript().length > 1);
  await capture("06-intro", 2);
  const ask = async (prefix: string, request: string) => {
    let draft = "";
    for (const word of request.split(" ")) {
      draft += (draft ? " " : "") + word;
      await type(draft);
      await capture(`${prefix}-${draft.length}`, draft === request ? 1 : 0.12);
    }
    await click("Send", () => has("Stop") || inChat(request));
    await capture(`${prefix}-sent`, 0.7);
    let prev = "";
    for (let i = 0; i < 55; i++) {
      const signature = () => JSON.stringify([ui.transcript(), has("Send"), has("Stop")]);
      await until("reply", () => signature() !== prev && inChat(request));
      prev = signature();
      if (has("Retry reply") || inChat("Couldn’t finish")) throw Error("Model run failed");
      if (has("Allow once")) throw Error("Unexpected approval request");
      if (has("Send") && !has("Stop") && !inChat("Working…")) break;
      await capture(`${prefix}-run-${i}`, 0.32);
    }
    await until("turn completed", () => has("Send") && !has("Stop"));
    await capture(`${prefix}-done`, 2.7);
  };
  await ask(
    "07-inbox",
    "Check Mail for the workshop RSVPs. How many people are coming and how many seats are left?",
  );
  assert(mail.calls.some((c) => !c.error && !c.write));
  assert.equal(mail.writes.length, 0);
  assert(inChat("21"), "Missing updated headcount");
  await ask(
    "08-computer",
    "Save a brief in workshop.txt, then make a bold, colorful HTML workshop poster and open it full screen on your computer.",
  );
  const file = await rpc<{ content: string }>(api, headers, "computer/readFile", {
    botId,
    path: "workshop.txt",
  });
  assert.match(file.content, /21/);
  const machine = await rpc<{ kind: string; state: string }>(api, headers, "computer/status", {
    botId,
  });
  assert.equal(machine.state, "running");
  assert.equal(machine.kind, "boat");
  await click("Open computer", () => shown("Screen preview") || shown("Screen unavailable"));
  await capture("09-desktop", 3.5);
  assert(shown("Screen preview"));
  await click("View files", () => ui.buttons().some((p) => p.endsWith("workshop.txt")));
  await capture("10-files");
  await click(ui.buttons().find((p) => p.endsWith("workshop.txt"))!, () => shown("21"));
  await capture("11-brief", 3);
  await click("Back to chat", () => has("Send") && inChat("21"));
  await capture("12-chat", 2);
  await writeFile(resolve(dir, "frames.txt"), `${frames.join("\n")}\nfile '12-chat.png'\n`);
  await writeFile(
    resolve(dir, "result.json"),
    JSON.stringify(
      {
        computer: machine.kind,
        readTools: mail.calls.map((c) => c.tool),
        mailWrites: mail.writes.length,
        brief: file.content,
        frames: frames.length,
      },
      null,
      2,
    ),
  );
  execFileSync(
    "ffmpeg",
    [
      "-loglevel",
      "error",
      "-f",
      "concat",
      "-safe",
      "1",
      "-i",
      "frames.txt",
      "-vf",
      "fps=30",
      "-c:v",
      "libx264",
      "-crf",
      "14",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "Piper.mp4",
    ],
    { cwd: dir },
  );
}
