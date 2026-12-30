import { pathToFileURL } from "node:url";
import { mintToken } from "@rakazo/core/node/opaque-token";
import { Beeper } from "../../src/providers/integration/beeper/beeper.mjs";
import { startMuseServer } from "./server.mjs";
import { openTerminal, windowsDataDir, windowsStorage } from "./windows.mjs";

const PORT = 23374;
const MODES = { ask: "Ask Muse", direct: "Muse Chat" };
const USAGE = `Usage: pnpm muse [setup | run | copy <ask|direct> | forget <ask|direct>]

setup          Pair or re-pair one or both routes with separate Beeper side chats.
run            Start the paired routes on 127.0.0.1:${PORT}. This is the default.
copy ask       Copy only the Ask Muse bearer token.
copy direct    Copy only the Muse Chat bearer token.
forget ask     Remove the Ask Muse pairing and its bearer token.
forget direct  Remove the Muse Chat pairing and its bearer token.
Ctrl+C         Stop the helper. Escape cancels the current prompt.`;

const endpoint = (mode, port = PORT) => `http://127.0.0.1:${port}/rakazo/assistant/${mode}`;
const binding = ({ accountId, chatId }) => JSON.stringify([accountId, chatId]);

function quoted(value) {
  return JSON.stringify(value).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u{${character.codePointAt(0).toString(16).padStart(4, "0")}}`,
  );
}

function commandFor(args) {
  if (!args.length) return "run";
  if (args.length === 1 && ["setup", "run", "--help", "-h"].includes(args[0])) return args[0];
  if (args.length === 2 && ["copy", "forget"].includes(args[0]) && Object.hasOwn(MODES, args[1])) {
    return args[0];
  }
  throw new Error(USAGE);
}

function readPairing(config) {
  if (config === undefined || config === null) return;
  const connections = config?.connections;
  if (
    config?.version !== 1 ||
    typeof config.beeperToken !== "string" ||
    !/^[!-~]+$/.test(config.beeperToken) ||
    !connections ||
    typeof connections !== "object" ||
    Object.keys(connections).length === 0 ||
    !Object.entries(connections).every(
      ([mode, chat]) =>
        Object.hasOwn(MODES, mode) &&
        typeof chat?.token === "string" &&
        /^[A-Za-z0-9_-]{43}$/.test(chat.token) &&
        typeof chat.accountId === "string" &&
        chat.accountId.length > 0 &&
        typeof chat.chatId === "string" &&
        chat.chatId.length > 0,
    ) ||
    (connections.ask &&
      connections.direct &&
      (connections.ask.chatId === connections.direct.chatId ||
        connections.ask.token === connections.direct.token))
  ) {
    throw new Error("The saved Muse pairing is invalid.");
  }
  return config;
}

async function discover(beeper, signal, { allowUnavailableAccounts = false } = {}) {
  signal.throwIfAborted();
  const accounts = await beeper.accounts();
  signal.throwIfAborted();
  const discoveries = await Promise.allSettled(
    accounts.map(async (account) => {
      const chats = await beeper.chats(account.id);
      return chats.map((chat) => ({
        accountId: account.id,
        chatId: chat.id,
        label: `${chat.name} (${account.name})`,
      }));
    }),
  );
  signal.throwIfAborted();
  const chats = [];
  for (const discovery of discoveries) {
    if (discovery.status === "fulfilled") chats.push(...discovery.value);
    else if (!allowUnavailableAccounts) throw discovery.reason;
  }
  const counts = new Map();
  for (const chat of chats) counts.set(chat.label, (counts.get(chat.label) ?? 0) + 1);
  return chats.filter((chat) => counts.get(chat.label) === 1);
}

async function choose(terminal, title, options, signal) {
  terminal.write(title);
  for (const [index, option] of options.entries()) terminal.write(`${index + 1}. ${option}`);
  for (;;) {
    const answer = (await terminal.ask("Enter a number or cancel.", { signal })).trim();
    if (answer === "cancel" || answer === "") return;
    if (/^[1-9]\d*$/.test(answer) && Number(answer) <= options.length) return Number(answer) - 1;
    terminal.write("Choose one of the numbers shown.");
  }
}

async function setup({ config, storage, terminal, makeBeeper, signal }) {
  const reusable = config ? " Enter keeps the saved token." : "";
  const typed = (
    await terminal.ask(`Paste the Beeper Desktop access token.${reusable}`, {
      hidden: true,
      signal,
    })
  ).trim();
  if (typed === "cancel" || (!typed && !config)) return;
  const beeperToken = typed || config.beeperToken;
  if (!/^[!-~]+$/.test(beeperToken)) throw new Error("The Beeper access token must be one line.");
  const choice = await choose(
    terminal,
    "Which routes do you want to pair?",
    [MODES.ask, MODES.direct, "Both"],
    signal,
  );
  if (choice === undefined) return;
  const modes = [["ask"], ["direct"], ["ask", "direct"]][choice];
  const connections = Object.fromEntries(
    Object.entries(config?.connections ?? {}).filter(([mode]) => !modes.includes(mode)),
  );
  let chats = await discover(makeBeeper(beeperToken), signal);
  for (const [mode, retained] of Object.entries(connections)) {
    if (
      beeperToken !== config.beeperToken &&
      !chats.some((chat) => binding(chat) === binding(retained))
    ) {
      throw new Error(
        `The new Beeper token cannot verify the retained side chat for ${MODES[mode]}. Pair both routes to change the token.`,
      );
    }
    chats = chats.filter(({ chatId }) => chatId !== retained.chatId);
  }
  if (new Set(chats.map(({ chatId }) => chatId)).size < modes.length) {
    throw new Error("Beeper needs a uniquely named, writable Muse side chat for each route.");
  }
  for (const mode of modes) {
    const selection = await choose(
      terminal,
      `Choose a side chat for ${MODES[mode]}.`,
      chats.map(({ label }) => quoted(label)),
      signal,
    );
    if (selection === undefined) return;
    const { accountId, chatId } = chats[selection];
    chats = chats.filter((chat) => chat.chatId !== chatId);
    const previous = config?.connections[mode];
    const token =
      previous?.accountId === accountId && previous.chatId === chatId
        ? previous.token
        : mintToken();
    connections[mode] = { token, accountId, chatId };
  }
  signal.throwIfAborted();
  await storage.write({ version: 1, beeperToken, connections });
  for (const mode of modes) terminal.write(`${MODES[mode]} ${endpoint(mode)}`);
  terminal.write("Use the copy command for each route you want to add in Rakazo.");
}

function deliverViaTerminal(terminal, beeper, destinations) {
  let queue = Promise.resolve();
  function queuePrompt(signal, prompt) {
    const answer = queue.then(() => {
      signal.throwIfAborted();
      return prompt();
    });
    queue = answer.then(
      () => {},
      () => {},
    );
    return answer;
  }

  function approve({ mode, text, signal }) {
    return queuePrompt(signal, async () => {
      const { accountId, chatId } = destinations[mode];
      const destination = await beeper.destination(accountId, chatId, signal);
      signal.throwIfAborted();
      terminal.write(`${MODES[mode]} to ${quoted(destination.label)}`);
      terminal.write(quoted(text));
      const approval = await terminal.ask(
        "Send this exact text? Type yes to send or cancel to decline.",
        {
          signal,
        },
      );
      signal.throwIfAborted();
      if (approval.trim() !== "yes") {
        throw Object.assign(new Error("Muse delivery declined."), { code: "MUSE_DELIVERY_DENIED" });
      }
      return destination;
    });
  }

  async function deliver({ mode, text, signal, onSent, destination }) {
    const { accountId, chatId } = destinations[mode];
    return beeper.ask({
      accountId,
      chatId,
      approval: destination,
      text,
      signal,
      onSent,
      acceptReply({ text: reply, linked }) {
        return queuePrompt(signal, async () => {
          terminal.write(`Reply from ${quoted(destination.label)} for ${MODES[mode]}`);
          terminal.write(quoted(reply));
          if (!linked) terminal.write("This reply is not linked to the outgoing message.");
          const answer = (
            await terminal.ask("Type yes to accept, no to keep waiting, or cancel to stop.", {
              signal,
            })
          ).trim();
          signal.throwIfAborted();
          if (answer === "cancel") throw new Error("Stopped waiting for the Muse reply.");
          return answer === "yes";
        });
      },
    });
  }
  return { approve, deliver };
}

async function run({ config, storage, terminal, makeBeeper, startServer, signal }) {
  const beeper = makeBeeper(config.beeperToken);
  const chats = await discover(beeper, signal, { allowUnavailableAccounts: true });
  const destinations = {};
  const connections = {};
  for (const [mode, pinned] of Object.entries(config.connections)) {
    const chat = chats.find((candidate) => binding(candidate) === binding(pinned));
    if (!chat) {
      terminal.write(
        `The pinned side chat for ${MODES[mode]} is unavailable. Run setup to pair again.`,
      );
      continue;
    }
    destinations[mode] = chat;
    connections[mode] = { token: pinned.token, binding: binding(pinned) };
  }
  if (!Object.keys(connections).length) throw new Error("No pinned Muse side chat is available.");
  const server = await startServer({
    port: PORT,
    connections,
    dataDir: storage.dataDir,
    ...deliverViaTerminal(terminal, beeper, destinations),
  });
  try {
    for (const [mode, { label }] of Object.entries(destinations)) {
      terminal.write(`${MODES[mode]} ${endpoint(mode, server.port)} to ${quoted(label)}`);
    }
    terminal.write(
      "Keep this terminal open to approve outgoing text and replies. Ctrl+C stops the helper.",
    );
    if (!signal.aborted) {
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    }
  } finally {
    await server.close();
  }
}

export async function runMuseCli(
  args,
  {
    storage,
    terminal,
    signal,
    makeBeeper = (token) => new Beeper(token),
    startServer = startMuseServer,
  },
) {
  const command = commandFor(args);
  if (command === "--help" || command === "-h") {
    terminal.write(USAGE);
    return;
  }
  async function execute() {
    const config = readPairing(await storage.read());
    signal.throwIfAborted();
    if (command === "setup") return setup({ config, storage, terminal, signal, makeBeeper });
    if (command === "forget") {
      const mode = args[1];
      if (!config?.connections[mode]) {
        terminal.write(`${MODES[mode]} is already unpaired.`);
        return;
      }
      const connections = { ...config.connections };
      delete connections[mode];
      await storage.write(Object.keys(connections).length ? { ...config, connections } : null);
      terminal.write(`${MODES[mode]} pairing removed.`);
      return;
    }
    if (!config) throw new Error("Run setup to pair a Muse side chat first.");
    if (command === "copy") {
      const mode = args[1];
      const pinned = config.connections[mode];
      if (!pinned) throw new Error(`${MODES[mode]} is not paired.`);
      await storage.copy(pinned.token);
      terminal.write(
        `${MODES[mode]} bearer token copied. Paste it into the Rakazo MCP Bearer token field.`,
      );
      return;
    }
    return run({ config, storage, terminal, signal, makeBeeper, startServer });
  }
  return command === "copy" ? execute() : storage.exclusive(execute);
}

async function main(args) {
  const command = commandFor(args);
  const terminalOutput = { write: (line) => process.stdout.write(`${line}\n`) };
  if (command === "--help" || command === "-h") {
    terminalOutput.write(USAGE);
    return;
  }
  if (process.platform !== "win32") {
    throw new Error("The Muse helper requires Windows and PowerShell 7.");
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  const terminal =
    command === "copy" || command === "forget"
      ? terminalOutput
      : openTerminal(process.stdin, process.stdout, stop);
  process.on("SIGINT", stop);
  try {
    await runMuseCli(args, {
      storage: windowsStorage(await windowsDataDir()),
      terminal,
      signal: controller.signal,
    });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    process.exitCode = 130;
  } finally {
    process.off("SIGINT", stop);
    terminal.close?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
