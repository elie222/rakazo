import assert from "node:assert/strict";
import type { PrismaClient } from "@rakazo/db";
import { createThreadMessage, runAsSystem } from "@rakazo/db";
import type { ModelEmulatorStep } from "../model-emulator.js";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import type { solo } from "./solo.js";
import { inbox } from "./solo.js";

type Ui = Pick<
  Parameters<typeof solo>[3],
  "shown" | "click" | "type" | "shot" | "has" | "inChat" | "wait" | "send" | "connected" | "name"
>;

/** A seeded invitation to a local MCP server. The grant, resumed run and tool call use the API. */
export async function connectMail(
  api: string,
  headers: Record<string, string>,
  steps: ModelEmulatorStep[],
  prisma: PrismaClient,
  ui: Ui,
) {
  const { click, type, shot, has, inChat, wait, send } = ui;
  if (has("Dismiss checklist")) await click("Dismiss checklist", () => !has("Dismiss checklist"));
  await click("Create", () => has("New bot"));
  await shot("01-create");
  await click("New bot", () => has("Create bot") && has("Shape 2"));
  send({ field: "name", text: "Piper" });
  await wait("bot name", () => ui.name() === "Piper");
  await click("Shape 2", () => has("Cyber Cyan"));
  await click("Cyber Cyan", () => has("Create bot"));
  await shot("02-piper");
  steps.push({
    expect() {},
    response: { type: "text", text: "Hi, I’m Piper. What should we tackle first?" },
  });
  await click(
    "Create bot",
    () => has("Piper") && ui.connected() && has("Send") && inChat("tackle first"),
  );
  await shot("03-intro");
  const bot = (await rpc<{ id: string; name: string }[]>(api, headers, "bots/list")).find(
    (item) => item.name === "Piper",
  );
  assert(bot);
  const botId = bot.id;
  const { host, mail } = await inbox();
  try {
    const server = await rpc<{ id: string }>(api, headers, "mcp/servers/createForBots", {
      config: {
        name: "Gmail",
        slug: "gmail",
        transport: "streamable_http",
        endpoint: host.endpoint,
        secret: host.token,
      },
      botIds: [],
    });
    const grants = () =>
      rpc<{ serverId: string }[]>(api, headers, "mcp/assignments/list", { botId });
    const tool = "mcp__gmail__search_threads";
    steps.push(
      {
        async expect() {
          await runAsSystem("Blood Bot local integration invitation", async () => {
            const thread = await prisma.thread.findFirstOrThrow({
              where: { botId },
              select: { id: true },
            });
            await createThreadMessage(prisma, {
              threadId: thread.id,
              role: "bot",
              botId,
              markUnread: false,
              blocks: [
                {
                  kind: "mcp_approval",
                  name: "Gmail",
                  serverId: server.id,
                  transport: "streamable_http",
                  endpoint: host.endpoint,
                  needsOAuth: false,
                  status: "pending",
                },
              ],
            });
          });
        },
        response: { type: "text", text: "Connect Gmail so I can check the latest RSVPs." },
      },
      {
        expect() {},
        response: {
          type: "tool",
          id: "mail-tools",
          name: "find_tool",
          arguments: { names: [tool] },
        },
      },
      {
        expect(req) {
          const result = req.messages.findLast((m) => m.role === "tool");
          assert.match(String(result?.content), /search_threads/);
        },
        response: {
          type: "tool",
          id: "mail-rsvps",
          name: "use_tool",
          arguments: { name: `${server.id}:search_threads`, arguments: { query: "workshop" } },
        },
      },
      {
        expect(req) {
          const result = req.messages.findLast((m) => m.role === "tool");
          assert.match(String(result?.content), /Workshop RSVPs/);
          assert(mail.calls.some((c) => c.tool === "search_threads" && !c.error && !c.write));
        },
        response: {
          type: "text",
          text: "21 guests confirmed for Saturday’s workshop. There are 3 seats left.",
        },
      },
    );
    await type("Check Gmail for the workshop RSVPs. How many seats are left?");
    await shot("04-request");
    await click("Send", () => has("Connect") && inChat("latest RSVPs") && has("Send"));
    assert.equal((await grants()).length, 0);
    await shot("05-approval");
    await click("Connect", () => inChat("Connected") && !has("Connect"));
    await shot("06-connected");
    assert((await grants()).some((g) => g.serverId === server.id));
    const complete = () => inChat("21 guests") && has("Send");
    if (process.argv.includes("--never-ask")) {
      if (!complete()) await wait("Gmail search", () => complete() || has("Allow once"));
      assert(complete() && !has("Allow once") && !inChat("Allow Gmail"));
    } else {
      const approval = () => has("Allow once") && inChat("Allow Gmail");
      if (!approval()) await wait("Mail search permission", approval);
      assert.equal(mail.calls.length, 0);
      await shot("06-permission");
      await click("Allow once", complete);
    }
    assert.equal(mail.writes.length, 0);
    assert(!inChat("Find tool") && !inChat("Connectors execute tool"));
    await shot("07-mail");
    await click(
      "Connected apps",
      () => has("Disconnect") && ui.shown("Connected to Piper") && ui.shown("Google Calendar"),
    );
    await shot("07-apps");
    await click("Back to chat", () => has("Send") && inChat("21 guests"));
    return botId;
  } finally {
    await host.close();
  }
}
