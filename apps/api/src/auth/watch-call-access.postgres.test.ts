import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WatchCallCredential } from "@rakazo/contracts/voice-live";
import { VOICE_LIVE_WATCH_PATH, VOICE_LIVE_WS_PATH } from "@rakazo/contracts/voice-live";
import { asSystem, createDb } from "@rakazo/db";
import { expect, it, vi } from "vitest";
import { createApp } from "../app.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const origin = "http://127.0.0.1:5173";

it.skipIf(!databaseUrl)(
  "lets a watch open live calls, and nothing else, for as long as its phone is signed in",
  async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "rakazo-watch-call-"));
    const db = createDb(databaseUrl!);
    const handles = await createApp({
      databaseUrl: databaseUrl!,
      prisma: db.prisma,
      dataDir,
      sandboxProvider: "fake",
      agentRuntime: "scripted",
      wakeupDriver: "memory",
      signupsEnabled: "true",
      webOrigin: origin,
      authUrl: origin,
    });
    const server = createServer().on("upgrade", handles.handleUpgrade!);
    await once(server.listen(0, "127.0.0.1"), "listening");
    const { port } = server.address() as AddressInfo;
    const system = asSystem(db.prisma);
    const stamp = Date.now();

    const signUp = async (name: string) => {
      const email = `watch-call-${name}-${stamp}@example.test`;
      const response = await handles.app.request("/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin },
        body: JSON.stringify({ email, password: "test-password-123", name: "Watch" }),
      });
      expect(response.status).toBeLessThan(400);
      const cookies = response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]);
      return { email, cookie: cookies.join("; ") };
    };
    const post = (path: string, headers: Record<string, string>) =>
      handles.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", origin, ...headers },
        body: JSON.stringify({ json: {} }),
      });
    const issue = async (cookie: string) => {
      const response = await post(VOICE_LIVE_WATCH_PATH, { cookie });
      expect(response.status).toBe(200);
      return ((await response.json()) as WatchCallCredential).credential;
    };
    /** 101 when the server takes the caller; the call itself then ends, with no voice set up. */
    const connect = (credential: string, resume = "offer") =>
      new Promise<number>((resolve, reject) => {
        const path = `${VOICE_LIVE_WS_PATH}?botId=none&callId=watch&resume=${resume}`;
        get(`http://127.0.0.1:${port}${path}`, {
          headers: {
            authorization: `Bearer ${credential}`,
            origin: "rakazo://",
            connection: "Upgrade",
            upgrade: "websocket",
            "sec-websocket-version": "13",
            "sec-websocket-key": Buffer.alloc(16).toString("base64"),
          },
        })
          .on("upgrade", (_response, socket) => {
            socket.destroy();
            resolve(101);
          })
          .on("response", (response) => resolve(response.statusCode ?? 0))
          .on("error", reject);
      });

    try {
      const owner = await signUp("owner");
      const credential = await issue(owner.cookie);
      expect(await connect(credential)).toBe(101);
      expect(await connect(credential, "return")).toBe(101);
      expect(await connect(credential, "offer&screen=1")).toBe(401);

      const authorization = `Bearer ${credential}`;
      for (const path of ["/rpc/bots/list", "/api/voice/speak", VOICE_LIVE_WATCH_PATH]) {
        expect((await post(path, { authorization })).status, path).toBe(401);
      }

      const [payload, signature] = credential.split(".") as [string, string];
      const other = (await issue((await signUp("other")).cookie)).split(".")[0];
      expect(await connect(`${other}.${signature}`)).toBe(401);
      expect(await connect(payload)).toBe(401);

      const now = vi.spyOn(Date, "now").mockReturnValue(stamp - 31 * 24 * 60 * 60 * 1000);
      const old = await issue(owner.cookie);
      now.mockRestore();
      expect(await connect(old)).toBe(401);

      await handles.app.request("/api/auth/sign-out", {
        method: "POST",
        headers: { cookie: owner.cookie, origin },
      });
      expect(await connect(credential)).toBe(401);

      const removed = await signUp("removed");
      const withoutSpace = await issue(removed.cookie);
      const user = await system.user.findUniqueOrThrow({ where: { email: removed.email } });
      await system.spaceMember.deleteMany({ where: { userId: user.id } });
      expect(await connect(withoutSpace)).toBe(401);

      const deactivated = await signUp("deactivated");
      const withoutAccount = await issue(deactivated.cookie);
      await system.user.update({
        where: { email: deactivated.email },
        data: { deactivatedAt: new Date() },
      });
      expect(await connect(withoutAccount)).toBe(401);
    } finally {
      vi.restoreAllMocks();
      server.close();
      await handles.stop();
      await db.prisma.$disconnect();
      await db.pool.end();
      await rm(dataDir, { recursive: true, force: true });
    }
  },
  60_000,
);
