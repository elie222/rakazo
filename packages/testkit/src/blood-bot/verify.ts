import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";

import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { deferred } from "@rakazo/core/test-async";
import type { MailEmulator } from "../apps/mail.js";
import type { ModelEmulatorStep } from "../model-emulator.js";
import { startDelayProxy } from "../performance/delay-proxy.js";
import { STREAM_END, STREAMED_REPLY, streamChunks } from "../performance/web-chat-fixture.js";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import { verifyRegistration, verifyServer } from "./access.js";
import { measureReopens, sampleClient } from "./benchmark.js";
import { demoSteps, post, requests, seedWorkspace } from "./demo.js";
import { verifyDictation } from "./dictation.js";
import { emptyFrame, saveFrame, writeGallery } from "./screenshots.js";
import { verifySideChat } from "./side-chat.js";
import { solo } from "./solo.js";
import { verifyIncomingCall, verifyLiveCall, verifyVoice } from "./voice.js";
import { verifyWorkspace } from "./workspace.js";

const first =
  "The trail starts at the north entrance. Follow the river for two miles, then turn left at the stone bridge.";
const last = "Pack water, a light jacket and a map. The ridge trail gets windy in the afternoon.";
const question = "How do I reach the ridge trail, and what should I pack?";
export async function verify(
  apiUrl: string,
  headers: Record<string, string>,
  steps: ModelEmulatorStep[],
  groupId: string,
  assertComplete: () => void,
  prisma: import("@rakazo/db").PrismaClient,
  mailbox?: MailEmulator,
) {
  const showcase = process.argv.includes("--showcase") ? prisma : undefined;
  const dir = resolve("test-report/blood-bot", new Date().toISOString().replaceAll(":", "-"));
  await mkdir(dir, { recursive: true });
  const fixture = resolve(dir, "packing-list.txt");
  await writeFile(fixture, "Water, map, light jacket.\n");
  const bots = await rpc<{ id: string; name: string }[]>(apiUrl, headers, "bots/list");
  const scout = bots.find((bot) => bot.name === "Scout");
  assert(scout || mailbox || showcase);
  const botId = scout?.id ?? "";
  const snapshot = () =>
    rpc<{
      messages: Array<{
        id: string;
        role: string;
        runId: string;
        blocks: { text?: string; artifactId?: string }[];
      }>;
      run: { status: string } | null;
    }>(apiUrl, headers, "threads/get", { botId });
  let pauseHistory = false;
  const historyGate = deferred();
  let drop = false;
  let cut: (() => void) | undefined;
  let drops = 0;
  const proxy = await startDelayProxy({
    target: apiUrl,
    port: 0,
    delayMs: 0,
    hold: () => (pauseHistory ? historyGate.promise : Promise.resolve()),
    onResponse(path, status, disconnect) {
      if (path === "/rpc/threads/subscribe") cut = disconnect;
      if (drop && path === "/rpc/threads/send" && status === 200) {
        drop = false;
        drops++;
        disconnect();
      }
    },
  });
  const chooseServer = process.argv.includes("--choose-server");
  const start = performance.now();
  const child = spawn("apps/blood-bot/build/Verify.app/Contents/MacOS/BloodBot", [], {
    env: {
      PATH: process.env.PATH,
      ...(chooseServer ? { BLOOD_BOT_CLOUD: "1" } : { BLOOD_BOT_PORT: new URL(proxy.url).port }),
      BLOOD_BOT_ASSETS: "apps/blood-bot/build/Verify.app/Contents/Resources",
      BLOOD_BOT_OUTPUT: dir,
      BLOOD_BOT_FIXTURE: fixture,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

  let sequence = 0;
  const send = (action: Record<string, unknown>) => {
    sequence++;
    child.stdin.write(`${JSON.stringify(action)}\n`);
  };
  let dimensions = [0, 0];
  const screenshots: string[] = [];
  const samples: Record<string, number> = {};
  let frame = emptyFrame();
  const has = (label: string) => frame.buttons.includes(label);
  const shown = (text: string) => frame.labels.some((value) => value.includes(text));
  const inChat = (text: string) => frame.transcript.some((value) => value.includes(text));
  const wait = async (description: string, match: () => boolean) => {
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        (async () => {
          for (;;) {
            const next = await lines.next();
            assert(!next.done, `Window closed during ${description}`);
            if (next.value.startsWith("saved ")) {
              dimensions = next.value.split(" ").slice(1).map(Number);
              if (description === "saved") return;
              continue;
            }
            frame = JSON.parse(next.value);
            if (frame.sequence === sequence && match()) return;
          }
        })(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(
            () => reject(Error(`Timed out: ${description} ${JSON.stringify(frame).slice(-1400)}`)),
            mailbox && ["intro", "turn completed", "reply"].includes(description)
              ? 135000
              : showcase
                ? 60000
                : 18000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  let pointer = false;
  const click = async (button: string, match: () => boolean) => {
    assert(has(button), `Missing control: ${button}`);
    send({ click: button, pointer });
    await wait(button, match);
  };
  const type = async (text: string) => {
    send({ text });
    await wait("input", () => frame.draft === text);
  };
  const shot = async (name: string) => {
    send({ shot: `${name}.png` });
    await wait("saved", () => false);
    await saveFrame(dir, name, dimensions);
    screenshots.push(name);
  };
  const rss = () => sampleClient(child.pid).rssMiB;
  try {
    console.log("Evidence", dir);
    const access = { click, has, shown, shot, send, wait };
    const voice = process.argv.includes("--voice");
    const call = process.argv.includes("--live-call") || process.argv.includes("--turn-call");
    const incoming = process.argv.includes("--incoming-call");
    if (chooseServer || voice || call || incoming || process.argv.includes("--side-chat")) {
      if (incoming || call) {
        pointer = true;
        if (incoming) await verifyIncomingCall(access);
        else await verifyLiveCall(access, () => frame, type);
      } else if (chooseServer) {
        const writerReady = () => frame.connected && inChat("three headlines");
        await verifyServer(access, proxy.url, headers, writerReady);
      } else if (voice) {
        await verifyVoice(access, apiUrl, headers);
      } else {
        const writer = bots.find((bot) => bot.name === "Writer");
        assert(writer);
        await verifySideChat({ ...access, type, inChat, frame: () => frame }, steps, () =>
          import("./question.js").then(({ seedQuestion }) => seedQuestion(prisma, writer.id)),
        );
        assertComplete();
      }
      send({ quit: true });
      assert.equal((await exit)[0], 0);
      await writeGallery(dir, screenshots);
      return;
    }
    await wait("sign in", () => has("Sign in with demo account"));
    if (mailbox) {
      await solo(apiUrl, headers, mailbox, {
        dir,
        click,
        type,
        shot,
        has,
        shown,
        inChat,
        wait,
        send,
        connected: () => frame.connected,
        name: () => frame.name,
        buttons: () => frame.buttons,
        transcript: () => frame.transcript,
      });
      send({ quit: true });
      assert.equal((await exit)[0], 0);
      console.log("Verified single bot");
      return;
    }
    if (showcase) {
      await click(
        "Sign in with demo account",
        () => (has("Scout") && frame.connected) || shown("Create your first bot"),
      );
      await click("Account menu", () => has("Switch appearance"));
      await click("Switch appearance", () => has("Create"));
      if (process.argv.includes("--boat"))
        await click("Writer", () => frame.connected && inChat("drafted three headlines"));
      await shot("00-rail");
      if (!process.argv.includes("--boat")) {
        send({ wheel: 120 });
        await wait("sidebar scroll", () => frame.rail > 0);
        await shot("00-scrolled");
        const offset = frame.rail;
        send({ dragRail: true });
        await wait("sidebar thumb", () => frame.rail < offset);
        await shot("00-dragged");
      }
      const ui = {
        dir,
        click,
        type,
        shot,
        has,
        shown,
        inChat,
        wait,
        send,
        connected: () => frame.connected,
        name: () => frame.name,
        buttons: () => frame.buttons,
        transcript: () => frame.transcript,
      };
      const id = await (await import("./connect.js")).connectMail(
        apiUrl,
        headers,
        steps,
        showcase,
        ui,
      );
      await (await import("./showcase.js")).computerDemo(apiUrl, headers, steps, id, ui);
      assertComplete();
      send({ quit: true });
      assert.equal((await exit)[0], 0);
      return;
    }
    samples.launchToSignInMs = performance.now() - start;
    if (!process.argv.includes("--perf")) {
      await shot("01-sign-in");
      await click("Sign in", () => shown("Sign-in failed"));
      await shot("01-invalid");
    }
    await click("Sign in with demo account", () => has("Scout") && frame.connected);
    await click("Scout", () => shown("Message Scout") && frame.connected);
    if (process.argv.includes("--tables")) {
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
      assert(frame.transcript.includes("Paper marbling"));
      assert(frame.transcript.includes("Confirmed"));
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
      assert(frame.transcript.includes("Saturday"));
      assert(frame.transcript.includes("--- | ---"));
      await shot("table-stacked");
      assertComplete();
      send({ quit: true });
      assert.equal((await exit)[0], 0);
      return;
    }
    if (process.argv.includes("--perf")) {
      const openHistory = async () =>
        click("Writer", () => inChat("stands after turn 50") && frame.connected && has("Send"));
      await openHistory();
      if (has("Earlier messages"))
        await click("Earlier messages", () => inChat("What changed in the onboarding funnel"));
      const result = await measureReopens(child.pid, async (name) => {
        const begin = performance.now();
        if (name === "Writer") await openHistory();
        else await click("Scout", () => shown("Message Scout") && frame.connected);
        return performance.now() - begin;
      });
      const { measurements } = result;
      Object.assign(samples, result.samples);
      const marker = "Trail report";
      const chunks = streamChunks(`${marker}\n\n${STREAMED_REPLY}`, 100);
      steps.push({
        expect() {},
        response: {
          type: "stream",
          async *chunks(signal) {
            for (const chunk of chunks) {
              if (signal.aborted) return;
              yield chunk;
              await delay(50);
            }
          },
        },
      });
      await type("Prepare a detailed report.");
      const streamStart = performance.now();
      await click("Send", () => inChat(marker) && has("Stop"));
      samples.sendToFirstTextMs = performance.now() - streamStart;
      await wait("stream end", () => inChat(STREAM_END) && has("Send"));
      samples.sendToFinalMs = performance.now() - streamStart;
      const afterStream = sampleClient(child.pid);
      samples.afterStreamRssMiB = afterStream.rssMiB;
      samples.afterStreamFootprintMiB = afterStream.footprintMiB;
      samples.peakRssMiB = Math.max(
        samples.afterStreamRssMiB,
        ...measurements.map((m) => m.rssMiB),
      );
      const report = { ...result, chunks: chunks.length, samples };
      console.log("Measured", report.switchMs, samples, measurements.at(0), measurements.at(-1));
      send({ quit: true });
      const [code] = await exit;
      assert.equal(code, 0);
      assertComplete();
      await writeFile(resolve(dir, "performance.json"), JSON.stringify(report, null, 2));
      return;
    }
    assert(frame.streams.some((key) => key.endsWith("/notices")));
    assert(frame.streams.some((key) => key.endsWith("/live")));
    if (!has("Dismiss checklist")) await wait("onboarding", () => has("Dismiss checklist"));
    await seedWorkspace(apiUrl, headers);
    await shot("00-start");
    await click("Dismiss checklist", () => !has("Dismiss checklist"));
    await shot("02-empty");
    await click("Writer", () => inChat("three headlines") && frame.connected);
    pointer = true;
    await verifyDictation(access, type, () => frame);
    const newBot = async (suffix: string) => {
      await click("Create", () => has("New bot"));
      await shot(`02-create${suffix}`);
      await click("New bot", () => has("Create bot") && has("Shape 2"));
      await shot(`03-new-bot${suffix}`);
      await click("Choose space", () => has("Choose Studio"));
      await click("Choose Personal", () => has("Choose space"));
      send({ field: "name", text: "Piper" });
      await wait("bot name", () => frame.name === "Piper");
      await click("Shape 2", () => has("Cyber Cyan"));
      await click("Cyber Cyan", () => has("Create bot"));
      await shot(`04-piper${suffix}`);
    };
    for (const suffix of ["", "-dark"]) {
      if (suffix) {
        await click("Account menu", () => has("Switch appearance"));
        await click("Switch appearance", () => !has("Sign out"));
      }
      await shot(`01-chat${suffix}`);
      send({ commands: true });
      await wait("command menu", () => has("Dismiss command menu"));
      await shot(`commands${suffix}`);
      pointer = false;
      await click("Dismiss command menu", () => !has("Dismiss command menu"));
      pointer = true;
      send({ click: "Writer", hover: true });
      await wait("chat actions", () => has("Actions for Writer"));
      await click("Actions for Writer", () => has("Snooze"));
      await shot(`chat-actions${suffix}`);
      await click("Snooze", () => has("For an hour"));
      await click("Dismiss menu", () => !has("For an hour"));
      await click("Create", () => has("Bot templates"));
      await click("Bot templates", () => has("Morning briefing"));
      await shot(`templates${suffix}`);
      await click("Morning briefing", () => has("Back to templates"));
      await shot(`template-preview${suffix}`);
      await click("Close templates", () => !has("Close templates"));
      await newBot(suffix);
      await click("Cancel", () => !has("Create bot"));
      await click("Chat details", () => has("Bot settings") && has("New routine") && has("Wake"));
      await shot(`05-right${suffix}`);
      await click("Shared with you", () => shown("No shared pages"));
      await shot(`shared-pages${suffix}`);
      await click("Back", () => has("Bot settings"));
      await click("Bot settings", () => shown("Own computer"));
      await shot(`06-bot-settings${suffix}`);
      await click("Instructions", () => has("Back") && has("Save"));
      await shot(`instructions${suffix}`);
      await click("Back", () => has("More actions"));
      await click("More actions", () => has("Export"));
      await shot(`07-actions${suffix}`);
      await click("Close panel", () => !has("Close panel"));
      await click("Account menu", () => has("Sign out"));
      await shot(`08-account${suffix}`);
      await verifyWorkspace(access, suffix);
      await click("Account menu", () => has("Sign out"));
      await click("Settings", () => has("Close settings") && shown("demo@example.test"));
      await shot(`09-settings${suffix}`);
      if (suffix) {
        await click("Choose bot style", () => has("Matte"));
        await shot("10-style-dark");
        await click("Matte", () => !has("Matte") && shown("Matte"));
        assert.equal(
          (await rpc<{ botAvatarSet: string }>(apiUrl, headers, "me")).botAvatarSet,
          "matte",
        );
        await shot("10-matte-selected");
        await click("Choose bot style", () => has("Original"));
        await click("Original", () => !has("Original") && shown("Original"));
        for (const label of [
          "Models",
          "Approvals",
          "Computers",
          "Memory",
          "Skills",
          "Organization",
          "Usage",
        ]) {
          await click(
            label,
            () =>
              (label !== "Approvals" || frame.labels.includes("Mode")) &&
              !shown("Loading…") &&
              !frame.streams.some((key) => key.endsWith(`/pref:${label}`)),
          );
          await shot(`settings-${label.toLowerCase()}${suffix}`);
          if (label === "Organization") {
            await click("Members of Personal", () => frame.labels.includes("Members"));
            await shot("organization-members");
            await click("Back", () => has("Members of Personal"));
          }
        }
      }
      await click("Spaces", () => shown("Spaces") && shown("Personal"));
      await shot(`settings-spaces${suffix}`);
      await click("Settings for Personal", () => frame.labels.includes("Members"));
      await shot(`space-members${suffix}`);
      await click("Close settings", () => !has("Close settings"));
      await click("Find a chat", () => shown("Search chats"));
      await shot(`13-search${suffix}`);
      await click("Find a chat", () => !shown("Search chats"));
      await click("Activity", () => shown("No activity yet"));
      await shot(`14-activity${suffix}`);
      await click("Activity", () => has("Scout"));
      await click("Connected apps", () => shown("Integrations") && shown("Gmail"));
      await shot(`15-connect${suffix}`);
      send({ field: "apps", text: "Drive" });
      await wait("search integrations", () => shown("Google Drive") && !shown("Gmail"));
      await click("Back to chat", () => !shown("Integrations"));
      await click("Launch team", () => inChat("release notes are ready") && frame.connected);
      await shot(`11-group${suffix}`);
      await click("Chat details", () => has("Show all") && shown("Pages"));
      await shot(`12-group-panel${suffix}`);
      await click("Close panel", () => !has("Close panel"));
      await click("Writer", () => inChat("three headlines") && frame.connected);
    }
    await click("Account menu", () => has("Switch appearance"));
    await click("Switch appearance", () => has("Scout"));
    pointer = false;
    await click("Scout", () => shown("Message Scout") && frame.connected);

    await click("Find a chat", () => shown("Search chats"));
    send({ field: "search", text: "Launch team" });
    await wait("filter", () => has("Launch team") && !has("Writer"));
    await shot("02-search");
    await click("Find a chat", () => has("Writer"));
    samples.emptyRssMiB = rss();
    await type("Résumé 👋");
    // A cached transcript must paint even if the server cannot answer yet.
    pauseHistory = true;
    try {
      await click("Writer", () => inChat("three headlines") && frame.draft === "");
      assert(!frame.connected);
      await shot("cached-writer");
    } finally {
      pauseHistory = false;
      historyGate.resolve();
    }
    await wait("Writer revalidated", () => frame.connected && inChat("three headlines"));
    await click("Scout", () => frame.connected && frame.draft === "Résumé 👋");
    await click("Studio", () => shown("Message Editor"));
    await shot("03-studio");
    await click("Personal", () => frame.draft === "Résumé 👋" && frame.connected);
    await click("Scout", () => frame.connected && frame.draft === "Résumé 👋");
    await type(question);
    const gate = deferred();
    steps.push({
      expect(req) {
        assert(JSON.stringify(req.messages).includes(question));
      },
      response: {
        type: "stream",
        async *chunks(signal) {
          yield first;
          await Promise.race([gate.promise, once(signal, "abort")]);
          if (!signal.aborted) yield `\n\n${last}`;
        },
      },
    });
    const sent = performance.now();
    await click("Send", () => inChat("The trail starts") && has("Stop") && inChat(question));
    samples.sendToPartialMs = performance.now() - sent;
    assert(!inChat(last));
    await shot("04-streaming");
    await click("Writer", () => frame.connected && inChat("three headlines"));
    const checkAnswer = await (await import("./question.js")).seedQuestion(prisma, botId);
    await click("Scout", () => frame.connected && inChat("The trail starts") && has("Stop"));
    assert.equal(frame.transcript.filter((line) => line.includes("The trail starts")).length, 1);
    await shot("04-reopened");
    await click("Saturday", () => has("✓  Saturday"));
    await shot("04-tool-question");
    await click("Send answer", () => shown("Answered"));
    await checkAnswer();
    await type("Keep this draft");
    gate.resolve();
    await wait("final text", () => inChat(last) && has("Send"));
    assert.equal(frame.draft, "Keep this draft");
    const history = await snapshot();
    assert.equal(history.messages.filter((m) => m.blocks[0]?.text === question).length, 1);
    assert.equal(history.messages.at(-1)?.blocks[0]?.text, `${first}\n\n${last}`);
    await type("");
    await shot("05-complete");
    await click("Account menu", () => has("Switch appearance"));
    await click("Switch appearance", () => inChat(last));
    await shot("06-dark");
    send({ width: 820, height: 680 });
    await wait("resize", () => inChat(last));
    await shot("07-compact");
    await click("Account menu", () => has("Switch appearance"));
    await click("Switch appearance", () => inChat(last));
    send({ width: 1120, height: 740 });
    await wait("resize", () => inChat(last));
    steps.push(
      {
        expect() {},
        response: {
          type: "tool",
          id: "save",
          name: "write_file",
          arguments: { path: "notes/result.txt", content: "hello" },
        },
      },
      {
        expect(req) {
          const tool = req.messages.findLast((m) => m.role === "tool");
          assert.equal(tool?.tool_call_id, "save");
          assert.equal(JSON.parse(String(tool?.content)).ok, true);
        },
        response: { type: "text", text: "Saved notes/result.txt." },
      },
    );
    await type("Save hello to notes/result.txt.");
    await click("Send", () => inChat("Saved notes/result.txt.") && has("Send"));
    const file = await rpc<{ content: string }>(apiUrl, headers, "computer/readFile", {
      botId,
      path: "notes/result.txt",
    });
    assert.equal(file.content, "hello");
    await shot("08-tool");
    await click("Open computer", () => has("View files"));
    await click("View files", () => has("notes"));
    await click("notes", () => has("notes/result.txt"));
    await shot("08-folder");
    await click("notes/result.txt", () => shown("hello"));
    await click("View files", () => has("notes/result.txt"));
    await click("Parent folder", () => has("notes"));
    await click("Back to chat", () => has("Attach file"));
    steps.push({ expect() {}, response: { type: "text", text: "I received your packing list." } });
    await click("Attach file", () => has("Remove file"));
    await type("Keep this list with the route.");
    await click("Send", () => inChat("I received your packing list.") && has("Send"));
    const upload = (await snapshot()).messages.flatMap((m) => m.blocks).find((b) => b.artifactId);
    assert(upload?.artifactId);
    const artifact = await rpc<{ contentBase64: string }>(apiUrl, headers, "artifacts/get", {
      botId,
      artifactId: upload.artifactId,
    });
    assert.deepEqual(Buffer.from(artifact.contentBase64, "base64"), await readFile(fixture));
    await shot("09-attachment");
    steps.push({
      expect() {},
      response: { type: "hold", text: "I am checking the longer alternative route." },
    });
    await type("Look for a longer route.");
    await click("Send", () => inChat("I am checking") && has("Stop"));
    await click("Stop", () => has("Send") && !shown("Receiving reply"));
    await shot("10-stopped");
    for (const answer of ["allow", "deny"]) {
      const response =
        answer === "allow" ? "I typed Trail notes." : "I left the computer unchanged.";
      const id = `type-${answer}`;
      steps.push(
        {
          expect(req) {
            assert(req.tools?.some((t) => t.function.name === "computer_act"));
          },
          response: {
            type: "tool",
            id,
            name: "computer_act",
            arguments: {
              actions: [{ kind: "type", text: "Trail notes" }],
              observe: false,
              settle_ms: 0,
            },
          },
        },
        {
          expect(req) {
            const result = req.messages.findLast((m) => m.role === "tool");
            assert.equal(result?.tool_call_id, id);
            if (answer === "allow") assert.equal(JSON.parse(String(result?.content)).completed, 1);
            else assert.match(String(result?.content), /denied/i);
          },
          response: { type: "text", text: response },
        },
      );
      await type("Type Trail notes on the computer.");
      await click("Send", () => frame.buttons.some((b) => b.startsWith("Allow")));
      const pending = await snapshot();
      assert.equal(pending.run?.status, "waiting_input");
      await shot(`12-approval-${answer}`);
      const action = frame.buttons.find((b) =>
        answer === "allow" ? b === "Allow once" : b === "Deny",
      );
      assert(action, `Missing approval option ${frame.buttons.join(", ")}`);
      await click(action, () => inChat(response) && has("Send"));
      await shot(`13-result-${answer}`);
    }
    steps.push(
      {
        expect() {},
        response: {
          type: "tool",
          id: "pick",
          name: "ask_user",
          arguments: { question: "Which folder?", options: ["Work", "Personal notes"] },
        },
      },
      {
        expect(req) {
          const result = req.messages.findLast((m) => m.role === "tool");
          assert.equal(result?.tool_call_id, "pick");
          assert(String(result?.content).includes("Work"));
        },
        response: { type: "text", text: "Folder selected." },
      },
    );
    await type("Ask which folder to use.");
    await click("Send", () => has("Work"));
    await shot("14-question");
    await click("Work", () => inChat("Folder selected.") && has("Send"));
    assert(cut);
    cut();
    await wait("disconnected", () => shown("Connection interrupted"));
    await shot("15-disconnected");
    steps.push({ expect() {}, response: { type: "text", text: "The map has been updated." } });
    await rpc(apiUrl, headers, "threads/send", { botId, text: "Update the map." });
    await wait(
      "reconnected",
      () => inChat("The map has been updated.") && frame.connected && has("Send"),
    );
    await shot("16-reconnected");
    steps.push({ expect() {}, response: { type: "text", text: "Route confirmed." } });
    await type("Confirm the route.");
    drop = true;
    await click(
      "Send",
      () =>
        shown("Connection interrupted") &&
        inChat("Route confirmed.") &&
        has("Send") &&
        frame.draft === "Confirm the route.",
    );
    assert.equal(drops, 1);
    await click("Writer", () => inChat("three headlines"));
    await click(
      "Scout",
      () => inChat("Route confirmed.") && frame.draft === "Confirm the route." && frame.connected,
    );
    assert.equal(
      (await snapshot()).messages.filter((m) =>
        m.blocks.some((b) => b.text === "Confirm the route."),
      ).length,
      1,
    );
    await click(
      "Send",
      () => inChat("Route confirmed.") && has("Send") && !shown("Connection interrupted"),
    );
    assert.equal(
      (await snapshot()).messages.filter((m) =>
        m.blocks.some((b) => b.text === "Confirm the route."),
      ).length,
      1,
    );
    await shot("17-retried");
    steps.push({
      expect() {},
      response: { type: "error", status: 400, message: "Synthetic request failure." },
    });
    await type("Check the weather.");
    await click("Send", () => inChat("Couldn’t finish this reply.") && has("Send"));
    assert(!has("Retry reply"));
    await shot("18-refused");
    // Keep the outage active across any automatic model transport retries.
    const outage: ModelEmulatorStep = {
      expect() {
        steps.push(outage);
      },
      response: {
        type: "error",
        status: 503,
        message: "Our servers are currently overloaded. Please try again later.",
      },
    };
    steps.push(outage);
    await type("Check the new forecast.");
    await click("Send", () => has("Retry reply"));
    assert.equal((await snapshot()).run?.status, "failed");
    await shot("18-failed");
    assert.equal(steps.pop(), outage);
    steps.push({ expect() {}, response: { type: "text", text: "The forecast is clear." } });
    await click("Retry reply", () => inChat("The forecast is clear.") && has("Send"));
    assert.equal(
      (await snapshot()).messages.filter((m) =>
        m.blocks.some((b) => b.text === "Check the new forecast."),
      ).length,
      1,
    );
    await shot("19-recovered");
    samples.completedRssMiB = rss();
    await click("Account menu", () => has("Sign out"));
    await click("Sign out", () => has("Sign in with demo account") && !has("Scout"));
    await click("Sign in with demo account", () => has("Scout"));
    await click("Scout", () => inChat("I received your packing list.") && has("Send"));
    await shot("20-restored");
    if (!has("Dismiss checklist"))
      await wait("onboarding after sign-in", () => has("Dismiss checklist"));
    await click("Dismiss checklist", () => !has("Dismiss checklist"));
    await click(
      "Launch team",
      () => inChat("release notes are ready") && has("Mention a bot") && frame.connected,
    );
    await shot("21-team");
    await click("Account menu", () => has("Switch appearance"));
    await click("Switch appearance", () => has("Mention a bot"));
    await shot("22-team-dark");
    const record = process.argv.includes("--record");
    const frames: string[] = [];
    const hold = (name: string, seconds: number) =>
      frames.push(`file '${name}.png'\nduration ${seconds}`);
    const capture = async (seconds: number) => {
      if (!record) return;
      const name = `frame-${frames.length}`;
      await shot(name);
      screenshots.pop();
      hold(name, seconds);
    };
    hold("22-team-dark", 1.6);
    steps.push(...demoSteps());
    for (const [i, request] of requests.entries()) {
      await click("Mention a bot", () => has("@Writer"));
      await click("@Writer", () => has("Clear mention"));
      await capture(0.55);
      if (record) {
        for (let n = 1; n < request.length; n++) {
          await type(request.slice(0, n));
          await capture(0.065);
        }
      }
      await type(request);
      await capture(0.7);
      if (!i) await shot("23-mention");
      await click("Send", () => inChat(request) && has("Stop"));
      await capture(0.24);
      if (!i && record) {
        for (let j = 0; j < 16; j++) {
          await delay(78);
          await capture(0.14);
        }
      }
      if (!has("Send") || !inChat(i ? "Saved the post to launch.txt." : post))
        await wait(
          "demo reply",
          () => inChat(i ? "Saved the post to launch.txt." : post) && has("Send"),
        );
      const name = i ? "25-saved" : "24-group-reply";
      await shot(name);
      hold(name, 2);
    }
    const team = await rpc<{ messages: { botId?: string; blocks: { text?: string }[] }[] }>(
      apiUrl,
      headers,
      "threads/get",
      { groupId },
    );
    const author = team.messages.find((m) => m.blocks.some((b) => b.text === post))?.botId;
    assert(author);
    const writer = (await rpc<{ id: string; name: string }[]>(apiUrl, headers, "bots/list")).find(
      (b) => b.name === "Writer",
    );
    assert.equal(author, writer?.id);
    const saved = await rpc<{ content: string }>(apiUrl, headers, "computer/readFile", {
      botId: author,
      path: "launch.txt",
    });
    assert.equal(saved.content, post);
    if (record) {
      await writeFile(resolve(dir, "frames.txt"), `${frames.join("\n")}\nfile '25-saved.png'\n`);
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
          "15",
          "-pix_fmt",
          "yuv420p",
          "-movflags",
          "+faststart",
          "Blood-Bot.mp4",
        ],
        { cwd: dir },
      );
    }
    await click("Account menu", () => has("Artifacts"));
    await click("Artifacts", () => has("packing-list.txt"));
    await click("packing-list.txt", () => has("Save version 1"));
    await shot("artifact-versions");
    await click("Close workspace", () => !has("Close workspace"));
    await click("Message options", () => has("Pin message"));
    await click("React", () => has("Close reactions"));
    await shot("reactions");
    await click("Close reactions", () => has("Pin message"));
    await click("Pin message", () => !has("Pin message"));
    await click("Pinned messages", () => has("Reply to pinned message"));
    await shot("pinned-messages");
    await click("Reply to pinned message", () => has("Cancel reply"));
    await click("Cancel reply", () => !has("Cancel reply"));
    await click("Message options", () => has("Unpin message"));
    await click("Unpin message", () => !has("Unpin message"));
    await click("Message options", () => has("Reply"));
    await click("Reply", () => has("Cancel reply"));
    await shot("26-quote");
    await click("Cancel reply", () => !has("Cancel reply"));
    await click("Writer", () => inChat("three headlines") && frame.connected);
    await click("Message options", () => has("Reply"));
    await click("Reply", () => has("Cancel reply"));
    steps.push({ expect() {}, response: { type: "text", text: "Here is the shorter headline." } });
    await type("Shorten that headline.");
    await click("Send", () => inChat("Here is the shorter headline.") && has("Send"));
    const replies = await rpc<{ messages: { id: string; replyToMessageId?: string }[] }>(
      apiUrl,
      headers,
      "threads/get",
      { botId: author },
    );
    assert(replies.messages[0] && replies.messages[1]);
    assert.equal(replies.messages[1].replyToMessageId, replies.messages[0].id);
    await shot("27-reply");
    steps.push(
      {
        expect() {},
        response: {
          type: "tool",
          name: "ask_user",
          id: "sections",
          arguments: {
            question: "Which sections should I include?",
            multiple: true,
            options: ["Highlights", "Setup", "Pricing"],
          },
        },
      },
      {
        expect(req) {
          const result = req.messages.findLast((m) => m.role === "tool");
          assert.equal(result?.tool_call_id, "sections");
          assert.match(String(result?.content), /Highlights/);
          assert.match(String(result?.content), /Setup/);
        },
        response: {
          type: "text",
          text: "# Release notes\n- Share a chat with two bots.\n- Pick a name to choose who replies.\n\n> Start by opening Launch team.",
        },
      },
    );
    await type("Help me plan the release notes.");
    await click("Send", () => has("Highlights") && has("Setup"));
    await click("Highlights", () => has("Submit choices"));
    await click("Setup", () => has("✓  Setup"));
    await shot("28-multiple");
    await click("Submit choices", () => inChat("Start by opening Launch team.") && has("Send"));
    assert(inChat("•  Share a chat with two bots."));
    await shot("29-notes");
    pointer = true;
    await newBot("-submit");
    steps.push({
      expect() {},
      response: { type: "text", text: "Hi! What would you like me to help with first?" },
    });
    await click(
      "Create bot",
      () => has("Piper") && shown("Message Piper") && inChat("help with first") && has("Send"),
    );
    const piper = (await rpc<{ name: string; color: string }[]>(apiUrl, headers, "bots/list")).find(
      (bot) => bot.name === "Piper",
    );
    assert.equal(piper?.color.toUpperCase(), "#1CC3B0");
    await shot("16-created-dark");
    await click("Chat details", () => (has("Wake") || has("Open computer")) && has("New routine"));
    await shot("17-piper-right-dark");
    await click("Avatar Studio", () => has("Done"));
    await shot("18-avatar-dark");
    await click("Studio shape 3", () => has("Emerald"));
    await click("Emerald", () => has("Done"));
    await shot("18-avatar-edited");
    await click("Done", () => !has("Own shape") && has("Close panel"));
    const changed = (
      await rpc<{ name: string; color: string }[]>(apiUrl, headers, "bots/list")
    ).find((bot) => bot.name === "Piper");
    assert.equal(changed?.color.toLowerCase(), "#00c972::shape_2");
    await click("Close panel", () => !has("Close panel"));
    const createItem = async (label: string, field: string, value: string, submit: string) => {
      await click("Create", () => has(label));
      await click(label, () => has(submit));
      send({ field, text: value });
      await wait("item name", () => frame.name === value);
    };
    await createItem("New group chat", "group", "Briefing", "Create group");
    await click("Add Scout to the group", () => has("Remove Scout from the group"));
    await click("Add Writer to the group", () => has("Remove Writer from the group"));
    await shot("19-create-group");
    await click("Create group", () => has("Briefing") && has("Mention a bot") && frame.connected);
    await shot("20-group-created");
    await createItem("New section", "organization", "Ideas", "Create section");
    await shot("21-create-section");
    await click("Create section", () => has("Ideas") && !has("Create section"));
    await createItem("New private space", "organization", "Playground", "Create space");
    await shot("22-create-space");
    await click("Create space", () => has("Playground") && shown("Create your first bot"));
    await shot("23-space-created");
    await click("Account menu", () => has("Sign out"));
    await click("Sign out", () => has("Sign in with demo account"));
    assert(!frame.streams.some((key) => key.endsWith("/live") || key.endsWith("/notices")));
    await verifyRegistration(access);
    send({ quit: true });
    const [code] = await exit;
    assert.equal(code, 0);
    assertComplete();
    await writeFile(resolve(dir, "report.json"), JSON.stringify({ screenshots, samples }, null, 2));
    if (process.argv.includes("--compare")) await (await import("./compare.js")).compare(dir);
    await writeGallery(dir, screenshots);
    console.log("Verified", samples);
  } finally {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
    await proxy.close();
  }
}
