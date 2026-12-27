import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { measureReopens } from "./benchmark.js";

export async function measureExact(ids: Record<string, string>, lastMessageId: string) {
  const dir = resolve("test-report/blood-bot", new Date().toISOString().replaceAll(":", "-"));
  await mkdir(dir, { recursive: true });
  console.log("Evidence", dir);
  const { PATH, EXACT, TMPDIR, HOME, XDG_CACHE_HOME } = process.env;
  const { EXACT_MAC_BIN } = process.env;
  assert(EXACT && HOME && PATH && TMPDIR && EXACT_MAC_BIN);
  assert(lastMessageId && ids.Scout && ids.Writer);

  const agent = spawn(
    "bun",
    [
      "exact.mjs",
      "agent",
      "macos",
      "--storage",
      `bench-${Date.now()}`,
      "--size",
      "1120x740",
      "--chrome",
      "platform",
      "--live",
      "--stdin",
      "--json",
    ],
    {
      cwd: process.env.EXACT_APP_DIR ?? "apps/exact",
      env: {
        EXACT_MAC_BIN,
        PATH,
        EXACT,
        TMPDIR,
        HOME,
        XDG_CACHE_HOME,
        EXACT_IDENTITY: "-",
        RAKAZO_API_URL: "http://127.0.0.1:3100",
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exit = once(agent, "exit");
  const lines = createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
  async function op(value: string) {
    agent.stdin.write(`${value}\n`);
    const line = await lines.next();
    assert(!line.done, "Exact closed the drive");
    const decoded = JSON.parse(line.value);
    if (decoded.error) throw Error(decoded.error);
    return line.value;
  }
  const shot = async (key: string) => {
    const filename = resolve(dir, `${key}.png`);
    await op(`screenshot ${filename} window`);
    const png = await readFile(filename);
    assert.equal(png.readUInt32BE(16), 1120);
    assert.equal(png.readUInt32BE(20), 740);
  };
  const tree = async () => {
    await delay(100);
    return op("tree");
  };
  try {
    await op("resize 1120x740");
    let form = await tree();
    if (form.includes("continue-with-email")) {
      await op("tap continue-with-email");
      form = await tree();
    }
    assert(form.includes("email") && form.includes("password"));
    await op("type email demo@example.test");
    await op("type password demo-password-1234");
    await op("tap sign-in-submit");
    await delay(700);
    const inbox = await tree();
    await shot("inbox");
    assert(inbox.includes(`chat-${ids.Writer}`), "Missing Writer");
    async function select(name: "Writer" | "Scout") {
      const start = performance.now();
      await op(`tap chat-${ids[name]}`);
      // Let the live host process navigation before requesting a scoped view snapshot.
      await delay(75);
      for (;;) {
        try {
          const title = await op("tree thread-title");
          assert(title.includes(name), `Expected chat ${name}`);
          if (name === "Writer")
            assert(
              (await op(`tree message-${lastMessageId}`)).includes("stands after turn 50"),
              "Missing final message",
            );
          break;
        } catch (error) {
          if (performance.now() - start > 3000) throw error;
          await delay(30);
        }
      }
      return performance.now() - start;
    }
    await select("Writer");
    await delay(300);
    if ((await tree()).includes("panel-name")) await op("tap toggle-chat-details");
    const chat = await tree();
    assert(!chat.includes("panel-name"));
    await shot("writer");
    const ps = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
    const parents = new Map<number, number>();
    let pid: number | undefined;
    for (const line of ps.split("\n")) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      parents.set(Number(m[1]), Number(m[2]));
      if (m[3] === EXACT_MAC_BIN) pid = Number(m[1]);
    }
    assert(pid && agent.pid);
    let parent = parents.get(pid);
    while (parent && parent !== agent.pid) parent = parents.get(parent);
    assert.equal(parent, agent.pid, "Expected a child of the disposable Exact driver");

    const result = await measureReopens(pid, select);
    await shot("end");
    assert((await op(`tree message-${lastMessageId}`)).includes("stands after turn 50"));
    await writeFile(resolve(dir, "exact-performance.json"), JSON.stringify(result, null, 2));
  } finally {
    agent.stdin.end();
    await exit;
  }
}
