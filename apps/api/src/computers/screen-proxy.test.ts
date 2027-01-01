import { once } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import {
  addScreenProxyCapability,
  SCREEN_TARGET_ENDPOINT,
} from "@rakazo/core/node/screen-capability";
import type { PrismaClient } from "@rakazo/db";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountScreenTarget, screenUpgrade } from "./screen-proxy.js";

const secret = "fake-screen-secret";
const scope = {
  botId: "bot",
  computerId: "computer",
  botGeneration: 0,
  computerGeneration: 0,
  controlLeaseId: "lease",
};
function fixture(
  interactive = false,
  upstream = `http://127.0.0.1:49152/embed.html?view_only=${!interactive}`,
  headers?: Record<string, string>,
  stream?: { kind: "terminal" },
) {
  const computer = {
    screenGeneration: 0,
    providerRef: "fake-provider",
    state: "running",
    controlHolder: "user",
    controlLeaseId: "lease",
    controlBotId: "bot",
    controlLeaseExpiresAt: new Date(Date.now() + 60_000),
  };
  const bot = {
    id: "bot",
    computerId: "computer",
    archivedAt: null as Date | null,
    screenGeneration: 0,
    conversationMode: "shared",
    computer,
  };
  // The computer the capability names, while its bot is still the one the capability was for
  // and its chats are not private.
  const findFirst = vi.fn(async ({ where }) => {
    const linked = where.AND[0].OR[0].bots.some;
    const shared = where.AND[1].OR[1].bots.some;
    return where.id === bot.computerId &&
      bot.conversationMode !== shared.conversationMode.not &&
      Object.entries(linked).every(([key, value]) => bot[key as keyof typeof bot] === value)
      ? computer
      : null;
  });
  const app = new Hono();
  mountScreenTarget(app, { computer: { findFirst } } as unknown as PrismaClient, secret);
  const url = addScreenProxyCapability(
    upstream,
    secret,
    "https://app.example",
    { ...scope, stream },
    undefined,
    headers,
  );
  const path = new URL(url).pathname;
  const request = (value = path, credential = secret) =>
    app.request(SCREEN_TARGET_ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ path: value }),
    });
  return { bot, computer, findFirst, path, request };
}

describe("screen capability lifecycle authorization", () => {
  it("returns sealed provider headers only after lifecycle authorization", async () => {
    const headers = { cookie: "provider_auth=fake-private-token" };
    const { request, path, computer } = fixture(false, undefined, headers);
    expect(path).not.toContain("fake-private-token");
    expect(await (await request()).json()).toMatchObject({ headers });
    expect((await request(path, "wrong")).status).toBe(403);
    computer.state = "stopped";
    expect((await request()).status).toBe(403);
  });

  it("allows repeat assets and reconnects during the same active lifecycle", async () => {
    const { request, path } = fixture();
    expect((await request()).status).toBe(200);
    expect((await request(path.replace("/embed.html", "/websockify"))).status).toBe(200);
    expect((await request()).headers.get("cache-control")).toBe("no-store");
  });
  it("requires the proxy credential before looking up a capability", async () => {
    const { request, findFirst, path } = fixture();
    expect((await request(path, "wrong")).status).toBe(403);
    expect(findFirst).not.toHaveBeenCalled();
  });
  it("rejects stopped computers and old URLs after restart at the same address", async () => {
    const { request, computer } = fixture();
    computer.state = "stopped";
    expect((await request()).status).toBe(403);
    computer.state = "running";
    computer.screenGeneration++;
    expect((await request()).status).toBe(403);
  });
  it("serves a booting or saving computer and rejects one with no sandbox", async () => {
    const { request, computer } = fixture();
    computer.state = "booting";
    expect((await request()).status).toBe(200);
    computer.state = "suspending";
    expect((await request()).status).toBe(200);
    computer.state = "running";
    expect((await request()).status).toBe(200);
    computer.providerRef = "";
    expect((await request()).status).toBe(403);
  });
  it.each(["suspended", "stopped", "error"])("rejects a computer in %s", async (state) => {
    const { request, computer } = fixture();
    computer.state = state;
    expect((await request()).status).toBe(403);
  });
  it.each(["generation", "control lease"])("still checks %s while saving", async (change) => {
    const { request, computer } = fixture(true);
    computer.state = "suspending";
    expect((await request()).status).toBe(200);
    if (change === "generation") computer.screenGeneration++;
    else computer.controlLeaseExpiresAt = new Date(0);
    expect((await request()).status).toBe(403);
  });
  it("stops a link from the bot's shared days once its chats turn private", async () => {
    const { request, bot } = fixture();
    expect((await request()).status).toBe(200);
    bot.conversationMode = "private";
    expect((await request()).status).toBe(403);
  });
  it("revokes archived, reassigned, and restored bots", async () => {
    const { request, bot } = fixture();
    bot.archivedAt = new Date();
    expect((await request()).status).toBe(403);
    bot.archivedAt = null;
    bot.computerId = "other";
    expect((await request()).status).toBe(403);
    bot.computerId = "computer";
    bot.screenGeneration++;
    expect((await request()).status).toBe(403);
  });
  it.each(["expiry", "release", "replacement", "holder", "bot"])(
    "revokes control on lease %s",
    async (change) => {
      const { request, computer } = fixture(true);
      expect((await request()).status).toBe(200);
      if (change === "expiry") computer.controlLeaseExpiresAt = new Date(0);
      if (change === "release") computer.controlLeaseId = "";
      if (change === "replacement") computer.controlLeaseId = "new-lease";
      if (change === "holder") computer.controlHolder = "agent";
      if (change === "bot") computer.controlBotId = "other";
      expect((await request()).status).toBe(403);
    },
  );
  it("rejects legacy stateless capabilities", async () => {
    expect(
      (await fixture().request("/novnc/MTI3LjAuMC4x/49152/view/9999999999999.fake/embed.html"))
        .status,
    ).toBe(403);
  });
  // The web proxy rides out a 5xx as the API being down, so tampering must never produce one.
  it("refuses tampered capabilities with 403, never a server error", async () => {
    const { path, request, findFirst } = fixture(true);
    const [, , , policy, sealed] = path.split("/");
    const [expiry, token] = sealed!.split(".");
    const flipped = `${token!.slice(0, 20)}${token![20] === "A" ? "B" : "A"}${token!.slice(21)}`;
    const tampered = [
      path.replace(`/${policy}/`, policy === "control" ? "/view/" : "/control/"),
      path.replace(`/${expiry}.`, `/${Number(expiry) + 1}.`),
      path.replace(token!, flipped),
      path.replace(token!, token!.slice(0, 30)),
      path.replace(token!, "%%%"),
      path.replace(token!, ""),
      path.replace(`/${expiry}.`, "/1."),
      "/novnc/session/control/99999999999999999999999.abc/websockify",
    ];
    for (const value of tampered) expect((await request(value)).status).toBe(403);
    expect(findFirst).not.toHaveBeenCalled();
  });
  it("refuses a body that isn't a path with 403", async () => {
    const app = new Hono();
    mountScreenTarget(app, { computer: { findFirst: vi.fn() } } as unknown as PrismaClient, secret);
    for (const body of ["not json", "null", "{}", '{"path":1}', '{"path":["/novnc"]}']) {
      const response = await app.request(SCREEN_TARGET_ENDPOINT, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body,
      });
      expect(response.status).toBe(403);
    }
  });
  it("reuses one remote capability across polls and still revokes it", async () => {
    const upstream =
      "https://6100-sandbox.example/vnc.html?autoconnect=true&resize=scale&path=websockify%3Ftoken%3Dview-1&view_only=true";
    const { path, request, computer } = fixture(false, upstream);
    const again = new URL(addScreenProxyCapability(upstream, secret, "https://app.example", scope))
      .pathname;
    expect(again).toBe(path);
    expect((await request()).status).toBe(200);
    expect((await request(again.replace("/vnc.html", "/websockify"))).status).toBe(200);
    computer.screenGeneration++;
    expect((await request()).status).toBe(403);
  });
  it("keeps minting a new capability for loopback screens", () => {
    const upstream = "http://127.0.0.1:49152/embed.html?view_only=true";
    const first = addScreenProxyCapability(upstream, secret, "https://app.example", scope);
    const second = addScreenProxyCapability(upstream, secret, "https://app.example", scope);
    expect(new URL(first).pathname).not.toBe(new URL(second).pathname);
  });
  it("passes desktop and other non-http screen URLs through unsealed", () => {
    expect(
      addScreenProxyCapability("desktop://screen/computer", secret, "https://app.example", scope),
    ).toBe("desktop://screen/computer");
    expect(addScreenProxyCapability("local://preview", secret, "https://app.example", scope)).toBe(
      "local://preview",
    );
  });
});

it("binds a provider terminal to the current interactive lease", async () => {
  const stream = { kind: "terminal" } as const;
  const { request, computer } = fixture(
    true,
    "https://guest.example/websockify?view_only=false",
    undefined,
    stream,
  );
  expect(await (await request()).json()).toMatchObject({
    interactive: true,
    providerStream: "terminal",
  });
  computer.controlLeaseId = "new-lease";
  expect((await request()).status).toBe(403);
  expect((await fixture(false, undefined, undefined, stream).request()).status).toBe(403);
});

it("ends the provider session on socket close and refuses a stale upgrade", async () => {
  const { findFirst, path, computer } = fixture(
    true,
    "https://guest.example/websockify?view_only=false",
    undefined,
    { kind: "terminal" },
  );
  const serveControlStream = vi.fn<NonNullable<SandboxProvider["serveControlStream"]>>(
    async (_ref, _request, _stream, signal) => {
      await once(signal, "abort");
    },
  );
  const server = createServer();
  server.on(
    "upgrade",
    screenUpgrade({ computer: { findFirst } } as unknown as PrismaClient, secret, {
      serveControlStream,
    } as unknown as SandboxProvider),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected socket address");
    const open = () => {
      const req = httpRequest({
        hostname: "127.0.0.1",
        port: address.port,
        path: SCREEN_TARGET_ENDPOINT,
        headers: {
          authorization: `Bearer ${secret}`,
          "x-screen-path": Buffer.from(path).toString("base64url"),
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        },
      });
      const upgraded = once(req, "upgrade");
      req.end();
      return upgraded;
    };
    const [, socket] = await open();
    socket.destroy();
    await serveControlStream.mock.results[0]?.value;
    expect(serveControlStream.mock.calls[0]?.[3].aborted).toBe(true);
    expect(serveControlStream.mock.calls[0]?.[1]).toEqual({ kind: "terminal" });
    computer.controlLeaseId = "replaced";
    await expect(open()).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(serveControlStream).toHaveBeenCalledTimes(1);
  } finally {
    server.close();
  }
});
