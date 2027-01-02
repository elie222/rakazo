import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { SandboxProvider } from "@rakazo/adapter-kit";
import { acceptComputerStream, hasActiveComputerControl } from "@rakazo/adapters";
import { openScreenCapability, SCREEN_TARGET_ENDPOINT } from "@rakazo/core/node/screen-capability";
import { secretEquals } from "@rakazo/core/node/secret-equals";
import type { PrismaClient } from "@rakazo/db";
import { computerServesBot, runAsSystem } from "@rakazo/db";
import type { Hono } from "hono";
import { requestBodyLimit } from "../http/request-body-limit.js";

export function screenScope(
  bot: { id: string; screenGeneration: number },
  computer: { id: string; screenGeneration: number; controlLeaseId: string | null },
) {
  return {
    botId: bot.id,
    computerId: computer.id,
    botGeneration: bot.screenGeneration,
    computerGeneration: computer.screenGeneration,
    controlLeaseId: computer.controlLeaseId,
  };
}

function authenticated(authorization: string | undefined, secret: string) {
  return !!secret && secretEquals(authorization, `Bearer ${secret}`);
}

async function resolveScreen(prisma: PrismaClient, secret: string, path: string) {
  const capability = openScreenCapability(path, secret);
  if (!capability) return;
  const { scope, target } = capability;
  // The sealed capability, not a session, names the bot and computer.
  const computer = await runAsSystem("check a screen proxy capability", () =>
    prisma.computer.findFirst({
      where: {
        id: scope.computerId,
        AND: [
          computerServesBot(scope.botId, { screenGeneration: scope.botGeneration }),
          // A private bot's shared computer is off, so a link from its shared days stops working.
          {
            OR: [
              { scope: "member" },
              { bots: { some: { id: scope.botId, conversationMode: { not: "private" } } } },
            ],
          },
        ],
      },
      select: {
        screenGeneration: true,
        providerRef: true,
        kind: true,
        homeKey: true,
        state: true,
        controlHolder: true,
        controlLeaseId: true,
        controlBotId: true,
        controlLeaseExpiresAt: true,
      },
    }),
  );
  if (
    !computer ||
    computer.screenGeneration !== scope.computerGeneration ||
    !computer.providerRef ||
    !["running", "booting", "suspending"].includes(computer.state) ||
    (target.interactive &&
      (!hasActiveComputerControl(computer) ||
        !scope.controlLeaseId ||
        computer.controlLeaseId !== scope.controlLeaseId ||
        computer.controlBotId !== scope.botId))
  )
    return;
  return { scope, target, computer };
}

export function mountScreenTarget(app: Hono, prisma: PrismaClient, secret: string) {
  app.post(SCREEN_TARGET_ENDPOINT, requestBodyLimit(16 * 1024), async (c) => {
    c.header("cache-control", "no-store");
    if (!authenticated(c.req.header("authorization"), secret)) return c.body(null, 403);
    const body = await c.req.json().catch(() => null);
    const path =
      typeof body === "object" && body !== null && "path" in body ? body.path : undefined;
    if (typeof path !== "string") return c.body(null, 403);
    const session = await resolveScreen(prisma, secret, path);
    return session ? c.json(session.target) : c.body(null, 403);
  });
}

type Upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => void;

export function screenUpgrade(
  prisma: PrismaClient,
  secret: string,
  sandbox: SandboxProvider,
  next?: Upgrade,
): Upgrade {
  return (req, socket, head) => {
    if (req.url !== SCREEN_TARGET_ENDPOINT) {
      if (next) next(req, socket, head);
      else socket.destroy();
      return;
    }
    const encoded = req.headers["x-screen-path"];
    if (
      !authenticated(req.headers.authorization, secret) ||
      typeof encoded !== "string" ||
      !sandbox.serveControlStream
    ) {
      socket.destroy();
      return;
    }
    const path = Buffer.from(encoded, "base64url").toString();
    socket.on("error", () => socket.destroy());
    void resolveScreen(prisma, secret, path)
      .then((session) => {
        if (
          socket.destroyed ||
          !session?.scope.stream ||
          !session.target.interactive ||
          session.computer.state !== "running" ||
          !session.computer.providerRef
        ) {
          socket.destroy();
          return;
        }
        const { computer } = session;
        const ref = {
          kind: computer.kind,
          id: session.computer.providerRef,
          providerRef: session.computer.providerRef,
          botId: computer.homeKey,
        };
        const request = session.scope.stream;
        acceptComputerStream(req, socket, head, (stream, signal) =>
          sandbox.serveControlStream!(ref, request, stream, signal),
        );
      })
      .catch(() => socket.destroy());
  };
}
