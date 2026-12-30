import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runMuseCli } from "./cli.mjs";
import { openTerminal, windowsStorage } from "./windows.mjs";

const TOKEN = "synthetic-beeper-token";
const ACCOUNT = "test-account";
const ACCOUNTS = [{ id: ACCOUNT, name: "Test account" }];
const TEST_CHATS = [
  { id: "first", name: "First side chat" },
  { id: "second", name: "Second side chat" },
  { id: "third", name: "Third side chat" },
];

function fixture({
  answers = [],
  starter,
  chats = TEST_CHATS,
  accounts = ACCOUNTS,
  tokens = [TOKEN],
} = {}) {
  const shown = [];
  const copied = [];
  const controller = new AbortController();
  const storage = {
    async read() {
      return storage.config;
    },
    async write(config) {
      storage.config = config;
    },
    async copy(value) {
      copied.push(value);
    },
    exclusive: (action) => action(),
  };
  const sent = [];
  const run = (args, terminal = {}) =>
    runMuseCli(args, {
      storage,
      terminal: {
        write: (line) => shown.push(line),
        ask: async (question) => {
          shown.push(question);
          assert.ok(answers.length, "Unexpected terminal prompt");
          return answers.shift();
        },
        ...terminal,
      },
      signal: controller.signal,
      makeBeeper(token) {
        assert.ok(tokens.includes(token), "Unexpected synthetic Beeper token");
        return {
          accounts: async () => accounts,
          chats: typeof chats === "function" ? chats : async () => chats,
          async destination(accountId, chatId) {
            const account = accounts.find(({ id }) => id === accountId);
            const available = typeof chats === "function" ? await chats(accountId) : chats;
            const chat = available.find(({ id }) => id === chatId);
            return { accountId, chatId, label: `${chat.name} (${account.name})` };
          },
          async ask({ accountId, chatId, text, onSent, acceptReply }) {
            sent.push({ accountId, chatId, text });
            await onSent({ pendingMessageId: "test-pending" });
            if (await acceptReply({ text: "Unlinked\u202e reply", linked: false }))
              return "Unlinked";
            if (await acceptReply({ text: "Linked reply", linked: true })) return "Linked";
            throw new Error("No reply accepted");
          },
        };
      },
      startServer: starter,
    });
  return { run, storage, shown, sent, copied, stop: () => controller.abort() };
}

test("pairs both side chats, retains a pinned route token, and rotates the changed token", async () => {
  const answers = [TOKEN, "3", "1", "1"];
  const { run, storage, shown, copied } = fixture({ answers });
  await run(["setup"]);
  const initial = storage.config.connections;
  assert.equal(initial.ask.chatId, "first");
  assert.equal(initial.direct.chatId, "second");
  assert.match(initial.ask.token, /^[A-Za-z0-9_-]{43}$/);
  assert.match(initial.direct.token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(initial.ask.token, initial.direct.token);
  assert.match(shown.join("\n"), /First side chat \(Test account\)/);
  assert.match(shown.join("\n"), /Second side chat \(Test account\)/);

  await run(["copy", "direct"]);
  assert.deepEqual(copied, [initial.direct.token]);

  answers.push("", "3", "1", "2");
  await run(["setup"]);
  const updated = storage.config.connections;
  assert.equal(updated.ask.token, initial.ask.token);
  assert.equal(updated.direct.chatId, "third");
  assert.notEqual(updated.direct.token, initial.direct.token);
  for (const secret of [TOKEN, initial.ask.token, initial.direct.token, updated.direct.token]) {
    assert.ok(!shown.join("\n").includes(secret));
  }
});

test("re-pairing Ask Muse preserves Muse Chat and excludes its chat ID across accounts", async () => {
  const answers = [TOKEN, "3", "1", "1"];
  const { run, storage, shown } = fixture({
    answers,
    accounts: [...ACCOUNTS, { id: "another-account", name: "Another account" }],
    chats: async (account) =>
      account === ACCOUNT ? TEST_CHATS : [{ id: "second", name: "Other account side chat" }],
  });
  await run(["setup"]);
  const initial = storage.config.connections;

  const firstRepairLine = shown.length;
  answers.push("", "1", "2");
  await run(["setup"]);
  const updated = storage.config.connections;
  assert.equal(updated.ask.chatId, "third");
  assert.notEqual(updated.ask.token, initial.ask.token);
  assert.deepEqual(updated.direct, initial.direct);
  assert.doesNotMatch(
    shown.slice(firstRepairLine).join("\n"),
    /Second side chat|Other account side chat/,
  );
});

test("keeps the saved pairing when the new Beeper token cannot validate the retained chat", async () => {
  const replacement = "synthetic-replacement-token";
  const chats = [...TEST_CHATS];
  const answers = [TOKEN, "3", "1", "1"];
  const { run, storage, shown } = fixture({ answers, chats, tokens: [TOKEN, replacement] });
  await run(["setup"]);
  const initial = structuredClone(storage.config);

  chats.splice(1, 1);
  answers.push(replacement, "1", "2");
  await assert.rejects(run(["setup"]), /cannot verify the retained side chat for Muse Chat/);
  assert.deepEqual(storage.config, initial);
  assert.ok(!shown.join("\n").includes(replacement));
});

test("forget removes only the selected route, and forgetting the last clears the pairing", async () => {
  const { run, storage, copied, shown } = fixture({ answers: [TOKEN, "3", "1", "1"] });
  await run(["setup"]);
  const { ask, direct } = storage.config.connections;

  await run(["forget", "ask"]);
  await run(["forget", "ask"]);
  await assert.rejects(run(["copy", "ask"]), /Ask Muse is not paired/);
  await run(["copy", "direct"]);
  assert.deepEqual(copied, [direct.token]);

  await run(["forget", "direct"]);
  await assert.rejects(run(["run"]), /Run setup/);
  const saved = JSON.stringify(storage.config) ?? "";
  for (const secret of [TOKEN, ask.token, direct.token]) {
    assert.ok(!saved.includes(secret));
    assert.ok(!shown.join("\n").includes(secret));
  }
});

for (const [selection, mode] of [
  ["1", "ask"],
  ["2", "direct"],
]) {
  test(`pairs only the ${mode} route and can cancel a repair`, async () => {
    const answers = [TOKEN, selection, "1"];
    const { run, storage, copied } = fixture({ answers });
    await run(["setup"]);
    const initial = storage.config;
    assert.deepEqual(Object.keys(initial.connections), [mode]);
    answers.push("", "3", "1", "cancel");
    await run(["setup"]);
    assert.deepEqual(storage.config, initial);
    await assert.rejects(run(["copy", mode === "ask" ? "direct" : "ask"]), /not paired/);
    assert.deepEqual(copied, []);
  });
}

test("won't replace an unavailable pinned chat with a different ID of the same name", async () => {
  const chats = [...TEST_CHATS];
  const { run, shown } = fixture({ answers: [TOKEN, "1", "1"], chats });
  await run(["setup"]);
  chats[0] = { ...chats[0], id: "replacement" };
  await assert.rejects(run(["run"]), /No pinned Muse side chat is available/);
  assert.match(shown.join("\n"), /The pinned side chat for Ask Muse is unavailable/);
});

test("runs the other route when one pinned account cannot list its side chats", async () => {
  const accounts = [...ACCOUNTS, { id: "another-account", name: "Another account" }];
  let unavailable = false;
  let serverOptions;
  const { run, shown, stop } = fixture({
    answers: [TOKEN, "3", "1", "1"],
    accounts,
    chats: async (account) => {
      if (account === ACCOUNT) {
        if (unavailable) throw new Error("Synthetic account unavailable");
        return [TEST_CHATS[0]];
      }
      return [TEST_CHATS[1]];
    },
    starter: async (options) => {
      serverOptions = options;
      stop();
      return { port: 23374, close: async () => {} };
    },
  });
  await run(["setup"]);
  unavailable = true;
  await run(["run"]);
  assert.deepEqual(Object.keys(serverOptions.connections), ["direct"]);
  assert.match(shown.join("\n"), /The pinned side chat for Ask Muse is unavailable/);
  assert.match(
    shown.join("\n"),
    /Muse Chat http:\/\/127\.0\.0\.1:23374\/rakazo\/assistant\/direct to/,
  );
});

test("fails to start the server when neither pinned route is available", async () => {
  const chats = [...TEST_CHATS];
  const { run, shown } = fixture({
    answers: [TOKEN, "3", "1", "1"],
    chats,
    starter: async () => assert.fail("The server must stay stopped"),
  });
  await run(["setup"]);
  chats.splice(0, 2);
  await assert.rejects(run(["run"]), /No pinned Muse side chat is available/);
  assert.match(shown.join("\n"), /pinned side chat for Ask Muse is unavailable/);
  assert.match(shown.join("\n"), /pinned side chat for Muse Chat is unavailable/);
});

test("serializes previews, requires exact approval, and separately confirms replies", async () => {
  const started = Promise.withResolvers();
  let closed = false;
  const { run, shown, sent, stop } = fixture({
    answers: [TOKEN, "3", "1", "1"],
    starter: async (options) => {
      started.resolve(options);
      return {
        port: 23374,
        close: async () => {
          closed = true;
        },
      };
    },
  });
  await run(["setup"]);
  const prompts = [];
  const running = run(["run"], {
    ask(question, { signal }) {
      const response = Promise.withResolvers();
      const cancel = () => response.reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      prompts.push({ question, reply: response.resolve });
      return response.promise.finally(() => signal.removeEventListener("abort", cancel));
    },
  });
  const { approve, deliver, connections } = await started.promise;
  assert.deepEqual(Object.keys(connections), ["ask", "direct"]);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const operation = async (mode, text, signal = new AbortController().signal) => {
    const destination = await approve({ mode, text, signal });
    return deliver({ mode, text, signal, destination, onSent: async () => {} });
  };
  try {
    const ask = operation("ask", "First\nline\u001b\u009b");
    const direct = operation("direct", "Second question");
    const declined = assert.rejects(direct, { code: "MUSE_DELIVERY_DENIED" });
    await tick();
    assert.equal(prompts.length, 1);
    assert.equal(sent.length, 0);
    assert.ok(shown.includes('"First\\nline\\u001b\\u{009b}"'));
    assert.ok(shown.includes('Ask Muse to "First side chat (Test account)"'));
    assert.ok(!shown.includes('"Second question"'));

    prompts[0].reply("yes");
    await tick();
    assert.equal(prompts.length, 2);
    assert.ok(shown.includes('Muse Chat to "Second side chat (Test account)"'));
    prompts[1].reply("y");
    await declined;
    await tick();
    assert.equal(prompts.length, 3);
    assert.deepEqual(sent, [
      { accountId: ACCOUNT, chatId: "first", text: "First\nline\u001b\u009b" },
    ]);
    assert.ok(shown.includes('"Unlinked\\u{202e} reply"'));
    assert.ok(shown.includes("This reply is not linked to the outgoing message."));
    prompts[2].reply("no");
    await tick();
    assert.equal(prompts.length, 4);
    prompts[3].reply("yes");
    assert.equal(await ask, "Linked");

    const directApproved = operation("direct", "Approved direct question");
    await tick();
    prompts[4].reply("yes");
    await tick();
    assert.ok(shown.includes('Reply from "Second side chat (Test account)" for Muse Chat'));
    prompts[5].reply("yes");
    assert.equal(await directApproved, "Unlinked");
    assert.deepEqual(sent[1], {
      accountId: ACCOUNT,
      chatId: "second",
      text: "Approved direct question",
    });

    const controller = new AbortController();
    const cancelled = assert.rejects(operation("direct", "Cancelled preview", controller.signal), {
      name: "AbortError",
    });
    await tick();
    controller.abort();
    await cancelled;
    assert.equal(sent.length, 2);
  } finally {
    stop();
    await running;
  }
  assert.equal(closed, true);
});

test("terminal hides pasted tokens, discards input between prompts, and aborts on Ctrl+C", async () => {
  const input = new PassThrough();
  input.isTTY = true;
  input.isRaw = false;
  input.setRawMode = (raw) => {
    input.isRaw = raw;
  };
  const output = new PassThrough();
  output.isTTY = true;
  let shown = "";
  output.on("data", (chunk) => {
    shown += chunk.toString();
  });
  const controller = new AbortController();
  const terminal = openTerminal(input, output, () => controller.abort());
  try {
    const secret = terminal.ask("Token", { hidden: true });
    input.write(`${TOKEN}\r`);
    assert.equal(await secret, TOKEN);
    assert.ok(!shown.includes(TOKEN));
    input.write("yes\r");
    const answer = terminal.ask("Send?", { signal: controller.signal });
    input.write("no\r");
    assert.equal(await answer, "no");
    const interrupted = assert.rejects(terminal.ask("Again?", { signal: controller.signal }), {
      name: "AbortError",
    });
    input.write("\x03");
    await interrupted;
  } finally {
    terminal.close();
  }
  assert.equal(input.isRaw, false);
});

test("Windows retains a pairing in DPAPI and releases the exclusive lock", {
  skip: process.platform !== "win32",
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "rakazo-muse-test-"));
  const storage = windowsStorage(dir);
  const config = { token: TOKEN, label: "Synthetic 文" };
  try {
    assert.equal(await storage.read(), undefined);
    await storage.exclusive(async () => {
      await assert.rejects(
        windowsStorage(dir).exclusive(() => {}),
        /Close the running Muse helper/,
      );
      await storage.write(config);
    });
    assert.ok(!(await readFile(join(dir, "muse-pairing.dpapi"), "utf8")).includes(TOKEN));
    assert.deepEqual(await windowsStorage(dir).exclusive(() => storage.read()), config);
    const changed = { ...config, token: "rotated-synthetic-token" };
    await windowsStorage(dir).exclusive(() => storage.write(changed));
    assert.deepEqual(await windowsStorage(dir).read(), changed);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
