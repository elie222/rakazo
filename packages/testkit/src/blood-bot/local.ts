import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { createServer } from "node:net";
import { serve } from "@hono/node-server";
import { ComposioConnector, EmailEmulator, FakeComposioClient } from "@rakazo/adapters";
import { BOT_COLOR_LIST } from "@rakazo/contracts";
import { callRequestClientNonce } from "@rakazo/core";
import { createThreadMessage, runAsSystem } from "@rakazo/db";
import type { ModelEmulatorStep } from "../model-emulator.js";
import { startModelEmulator } from "../model-emulator.js";
import { seedBenchmarkThread } from "../performance/web-chat-fixture.js";
import { ensureUser, rpc } from "../screenshots/ios-screenshot-seed.js";
import { asSystem } from "../system-db.js";
import { demoSteps, requests } from "./demo.js";
import { inbox } from "./solo.js";
import { verify } from "./verify.js";

const exact = process.argv.includes("--exact");
if (exact && !process.argv.includes("--perf")) throw Error("Exact requires --perf");
const live = process.argv.includes("--solo");
if (live && (!process.env.OPENROUTER_API_KEY || !process.env.BOAT_API_KEY))
  throw Error("The live demo requires OpenRouter and Boat development credentials.");
const showcase = process.argv.includes("--showcase");
const boat = live || (showcase && process.argv.includes("--boat"));
if (boat && !process.env.BOAT_API_KEY)
  throw Error("The disposable computer needs Boat development credentials.");
const sandbox = boat ? "boat" : "fake";
const verifyMode =
  showcase || live || process.argv.includes("--verify") || process.argv.includes("--perf");
const demo = process.argv.includes("--demo");
const incoming = process.argv.includes("--incoming-call");
const voice = incoming || process.argv.includes("--voice") || process.argv.includes("--turn-call");
const runtime = !voice && (verifyMode || demo) ? "pi" : "scripted";
const listener = createServer().listen(exact ? 3100 : 0, "127.0.0.1");
await once(listener, "listening");
const address = listener.address();
if (!address || typeof address === "string") throw Error("No loopback address");
const apiUrl = `http://127.0.0.1:${address.port}`;
listener.close();
Object.assign(process.env, {
  MCP_ALLOW_PRIVATE_ENDPOINT: "true",
  NODE_ENV: "test",
  MODEL_STREAM_TIMEOUT_MS: live ? "90000" : "5000",
  MODEL_STREAM_MAX_RETRIES: "0",
  API_HOST: "127.0.0.1",
  API_URL: apiUrl,
  BETTER_AUTH_URL: apiUrl,
  WEB_ORIGIN: apiUrl,
  AGENT_RUNTIME: runtime,
  SANDBOX_PROVIDER: sandbox,
  WAKEUP_DRIVER: "memory",
  CLOUD_AGENT_PROVIDER: "emulator",
  RAKAZO_LIVE_MODEL_CATALOG: "off",
  ...(process.argv.includes("--meetings")
    ? {
        MEETING_PROVIDER: "emulator",
        MEETING_SIGNING_KEY: "test-meeting-signing-key-test-32chars",
        MEETING_PUBLIC_ORIGIN: "",
      }
    : {}),
  PAYMENT_WALLET_PROVIDER: "emulator",
  LOG_LEVEL: "warn",
  SIGNUPS_ENABLED: "true",
  SIGNUP_ALLOWLIST: "",
  CI: "1",
});
const { createApp } = await import("@rakazo/api/app");
const recovery =
  process.argv.includes("--verify") && process.argv.includes("--recovery")
    ? new EmailEmulator()
    : undefined;
const handles = await createApp({
  apiHost: "127.0.0.1",
  apiUrl,
  authUrl: apiUrl,
  webOrigin: "http://127.0.0.1:5173",
  agentRuntime: runtime,
  sandboxProvider: sandbox,
  wakeupDriver: "memory",
  signupsEnabled: "true",
  inboundEmail: { domain: "bots.example.test", secret: "local-fixture-only" },
  // Never inherit a delivery transport when exercising Mail against the local API.
  ...(recovery ? { email: recovery, signupAllowlist: "@example.test" } : {}),
  emailProvider: "none",
  botEmailSmtpUrl: "",
  emailEmulator: true,
  desktopPhonePairing: process.argv.includes("--choose-server"),
  composio: new ComposioConnector({
    client: new FakeComposioClient(
      // The showcase supplies Gmail through the local MCP emulator.
      showcase
        ? FakeComposioClient.defaultDirectory.filter((app) => app.slug !== "GMAIL")
        : undefined,
    ),
  }),
});
const server = serve({
  fetch: handles.app.fetch,
  hostname: "127.0.0.1",
  port: address.port,
}) as Server;
const steps: ModelEmulatorStep[] = [];
const model = await startModelEmulator({ apiKey: "local", steps });
const mailbox = live ? await inbox() : undefined;
try {
  const headers: Record<string, string> = recovery
    ? {}
    : (await ensureUser(apiUrl, "demo@example.test", "demo-password-1234", "Demo")).headers;
  if (recovery) {
    await verify(apiUrl, headers, steps, "", () => {}, handles.prisma, undefined, recovery);
  } else if (mailbox) {
    await rpc(apiUrl, headers, "models/connect", {
      provider: "openrouter",
      apiKey: process.env.OPENROUTER_API_KEY,
      modelId: "openai/gpt-6-luna",
      makeDefault: true,
    });
    await rpc(apiUrl, headers, "mcp/servers/createForBots", {
      config: {
        name: "Mail",
        slug: "mail",
        transport: "streamable_http",
        endpoint: mailbox.host.endpoint,
        secret: mailbox.host.token,
      },
      botIds: [],
    });
    await verify(apiUrl, headers, steps, "", () => {}, handles.prisma, mailbox.mail);
  } else {
    const connection = {
      provider: model.model.provider,
      modelId: model.model.id,
      baseUrl: model.baseUrl,
      apiKey: "local",
      contextWindow: 160000,
      maxTokens: 4096,
      supportsImages: true,
    };
    const { id: other } = await rpc<{ id: string }>(apiUrl, headers, "spaces/create", {
      name: "Studio",
    });
    // Keep avatar identities stable between independent Electron and Blood captures.
    const avatars: Record<string, [string, number]> = {
      Scout: ["blue", 4],
      Writer: ["violet", 7],
      Atlas: ["red", 1],
      Research: ["white", 2],
      Design: ["cyan", 0],
      Inbox: ["brown", 6],
      Finance: ["green", 5],
      Editor: ["orange", 3],
    };
    let lastMessageId = "";
    const personal: Record<string, string> = {};
    // Seed both Spaces before connecting a model. Otherwise the automatic greeting
    // races the first scripted turn and cancellation can interrupt run setup.
    const seeded: { auth: Record<string, string>; ids: string[] }[] = [];
    for (const [space, names] of [
      [
        "",
        process.argv.includes("--perf")
          ? ["Scout", "Writer", "Atlas"]
          : ["Scout", "Writer", "Atlas", "Research", "Design", "Inbox", "Finance"],
      ],
      [other, ["Editor"]],
    ] as const) {
      const auth: Record<string, string> = { ...headers };
      if (space) auth["x-rakazo-space-id"] = space;
      const ids: string[] = [];
      seeded.push({ auth, ids });
      for (const name of names) {
        const [color, shape] = avatars[name]!;
        const bot = await rpc<{ id: string }>(apiUrl, auth, "bots/create", {
          color: `${BOT_COLOR_LIST.find((item) => item.id === color)!.hex}::shape_${shape}`,
          name,
          title: "",
          description: "",
          instructions: "Complete the task.",
          ...(name === "Design" && process.argv.includes("--region")
            ? { conversationMode: "private" }
            : {}),
          notifyOnFinish: false,
        });
        if (!space) personal[name] = bot.id;
        ids.push(bot.id);
        if (name === "Writer" && process.argv.includes("--perf"))
          lastMessageId = (await seedBenchmarkThread(handles.prisma, bot.id, name, 100))
            .lastMessageId;
      }
    }
    if (process.argv.includes("--verify") && personal.Writer) {
      await asSystem(handles.prisma, "Blood Bot mail fixture").user.update({
        where: { email: "demo@example.test" },
        data: { emailVerified: true },
      });
      await asSystem(handles.prisma, "Blood Bot mail fixture").botEmailAddress.create({
        data: { botId: personal.Writer, name: "writer" },
      });
    }
    if (voice) {
      await rpc(apiUrl, headers, "voice/connect", {
        provider: "scripted",
        apiKey: "fake-scripted-voice-key",
        scope: "account",
      });
    } else if (verifyMode || demo) {
      for (const { auth, ids } of seeded) {
        await rpc(apiUrl, auth, "models/connect", connection);
        for (const botId of ids)
          await rpc(apiUrl, auth, "bots/update", {
            botId,
            modelProvider: connection.provider,
            modelId: connection.modelId,
          });
      }
    }
    let groupId = "";
    if (!process.argv.includes("--perf")) {
      const group = await rpc<{ id: string; threadId: string }>(apiUrl, headers, "groups/create", {
        name: "Launch team",
        botIds: [personal.Scout, personal.Writer],
      });
      groupId = group.id;
      await runAsSystem("Blood Bot demo conversations", async () => {
        for (const [speaker, text] of [
          ["", "What did customers say about group chats?"],
          [
            "Scout",
            "I read the 36 interviews. Two things stood out. People want bots to share context, and they want to choose who replies.",
          ],
          [
            "Writer",
            "Let’s show that in the announcement. Scout reads the interviews, then I turn the findings into a release note.",
          ],
          ["", "Let’s keep it short. What’s left before we publish?"],
          ["Scout", "Just the launch post. The screenshots and release notes are ready."],
        ] as const) {
          await createThreadMessage(handles.prisma, {
            threadId: group.threadId,
            role: speaker ? "bot" : "user",
            botId: speaker ? personal[speaker] : undefined,
            blocks: [{ kind: "text", text }],
            markUnread: false,
          });
        }
        for (const [name, text] of [
          ["Atlas", "The release notes are ready for review."],
          ["Writer", "I’ve drafted three headlines for launch day."],
          ["Research", "36 interviews, grouped by theme."],
          ["Design", "The new icon set is ready."],
          ["Inbox", "Two conversations need your reply."],
          ["Finance", "I’ve reconciled last month’s invoices."],
        ] as const) {
          const bot = await handles.prisma.bot.findUniqueOrThrow({
            where: { id: personal[name] },
            select: { thread: { select: { id: true } } },
          });
          if (bot.thread)
            await createThreadMessage(handles.prisma, {
              threadId: bot.thread.id,
              role: "bot",
              botId: personal[name],
              blocks: [{ kind: "text", text }],
              markUnread: false,
            });
        }
        if (incoming) {
          for (const name of ["Scout", "Writer"]) {
            const botId = personal[name];
            const thread = await handles.prisma.thread.findFirstOrThrow({ where: { botId } });
            const callId = randomUUID();
            await createThreadMessage(handles.prisma, {
              threadId: thread.id,
              role: "bot",
              botId,
              clientNonce: callRequestClientNonce(callId),
              blocks: [
                {
                  kind: "call_request",
                  status: "ringing",
                  reason:
                    name === "Scout" ? "A new route along the river" : "The weekend walking guide",
                  opening: "I found a quieter path along the river. Would you like the directions?",
                  expiresAt: new Date(Date.now() + 90_000).toISOString(),
                  callId,
                },
              ],
              markUnread: false,
            });
          }
        }
      });
    }
    if (exact) {
      await (await import("./exact.js")).measureExact(personal, lastMessageId);
    } else if (process.argv.includes("--electron")) {
      steps.push({
        expect() {},
        response: { type: "text", text: "Hi! What would you like me to help with first?" },
      });
      await (await import("./electron.js")).captureElectron(apiUrl);
    } else if (verifyMode) {
      if (showcase && process.argv.includes("--never-ask")) {
        const settings = await rpc<{ mode: string }>(apiUrl, headers, "autoReview/set", {
          scope: "account",
          mode: "never",
        });
        if (settings.mode !== "never") throw Error("Could not set Never ask for the demo");
      } else {
        const db = asSystem(handles.prisma, "Blood Bot verification");
        const me = await rpc<{ userId: string }>(apiUrl, headers, "me");
        await db.userActionApprovalRule.create({
          data: {
            userId: me.userId,
            effect: "require_approval",
            matchKind: "tool",
            matchValue: "computer_act",
          },
        });
      }
      await verify(apiUrl, headers, steps, groupId, () => model.assertComplete(), handles.prisma);
    } else {
      if (demo) {
        steps.push(...demoSteps());
        console.log("Open Launch team. Choose @Writer before each message.", requests);
      }
      console.log("READY", apiUrl);
      const client = spawn("apps/blood-bot/build/Blood Bot.app/Contents/MacOS/BloodBot", [], {
        env: {
          PATH: process.env.PATH,
          BLOOD_BOT_ASSETS: "apps/blood-bot/build/Blood Bot.app/Contents/Resources",
          BLOOD_BOT_PORT: String(address.port),
        },
        stdio: "inherit",
      });
      try {
        const [code] = await Promise.race([
          once(client, "exit"),
          once(process, "SIGTERM"),
          once(process, "SIGINT"),
        ]);
        if (typeof code === "number") process.exitCode = code;
      } finally {
        client.kill();
      }
    }
  }
} finally {
  try {
    if (boat) {
      await mailbox?.host.close();
      const { endFlowSession } = await import("../flows/runner.js");
      await endFlowSession(handles, sandbox, "demo@example.test", () =>
        console.log("Boat cleanup complete"),
      );
    }
  } finally {
    server.close();
    server.closeAllConnections();
    await handles.stop();
    await model.close();
  }
}
