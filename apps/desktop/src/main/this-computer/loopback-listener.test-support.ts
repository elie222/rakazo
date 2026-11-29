import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  Server,
  ServerResponse,
} from "node:http";
import { createServer, request as send } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DESKTOP_STACK_CHALLENGE_HEADER,
  DESKTOP_STACK_PROOF_HEADER,
  isStackChallenge,
  stackIdentityProof,
} from "@rakazo/core/node/desktop-stack-identity";

/** The stack probe path and the token header, as `main.ts` and the web server name them. */
export const STACK_PROBE_PATH = "/.well-known/rakazo-desktop-stack";
export const STACK_TOKEN_HEADER = "x-rakazo-desktop-stack-token";

export type LoopbackAnswer = (request: IncomingMessage, response: ServerResponse) => void;

/** A server started for a test: where it listens, and the headers of each request it received. */
export interface LoopbackListener {
  port: number;
  requests: IncomingHttpHeaders[];
}

const listening: Server[] = [];

/** A server on loopback that answers each request with `answer`. */
export async function listenLoopback(
  host: string,
  port: number,
  answer: LoopbackAnswer,
): Promise<LoopbackListener> {
  const requests: IncomingHttpHeaders[] = [];
  const server = createServer((request, response) => {
    requests.push(request.headers);
    answer(request, response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  listening.push(server);
  return { port: (server.address() as AddressInfo).port, requests };
}

/** Closes every server started for a test. A probe's kept-alive connection would hold one open. */
export async function closeLoopbackListeners() {
  await Promise.all(
    listening.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
}

/**
 * Another loopback address of this host, where an unrelated server can take the same port as the
 * stack. Null on a host with a single loopback address, which cannot hold both.
 */
export async function otherLoopbackHost(): Promise<{ bind: string; host: string } | null> {
  for (const candidate of [
    { bind: "127.0.0.2", host: "127.0.0.2" },
    { bind: "::1", host: "[::1]" },
  ]) {
    const server = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      server.once("error", () => resolve(false));
      server.listen(0, candidate.bind, () => resolve(true));
    });
    if (!bound) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return candidate;
  }
  return null;
}

/**
 * A server that holds the stack token and answers as the web server the stack runs: it names its
 * image to the token, and proves the token to a challenge, for the image it runs and the host it
 * is asked as. Anything else gets the 404 of a server started without one.
 */
export function stackWebServer(stackToken: string | null, imageTag: string): LoopbackAnswer {
  return (request, response) => {
    if (request.url?.split("?", 1)[0] !== STACK_PROBE_PATH) {
      response.writeHead(404).end("Not found");
      return;
    }
    const challenge = request.headers[DESKTOP_STACK_CHALLENGE_HEADER];
    const proof =
      stackToken !== null && isStackChallenge(challenge)
        ? stackIdentityProof(stackToken, {
            challenge,
            imageTag,
            host: request.headers.host ?? "",
          })
        : null;
    const known = stackToken !== null && request.headers[STACK_TOKEN_HEADER] === stackToken;
    if (proof === null && !known) {
      response.writeHead(404).end("Not found");
      return;
    }
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      ...(proof === null ? {} : { [DESKTOP_STACK_PROOF_HEADER]: proof }),
    });
    response.end(JSON.stringify({ ok: true, imageTag }));
  };
}

/** Headers that belong to one connection, so a relay leaves them out of what it passes on. */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade"]);

function endToEnd(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP_BY_HOP.has(name)),
  ) as OutgoingHttpHeaders;
}

/**
 * Another server that passes each request on to loopback `port`: the same method, path and
 * headers, so what it forwards to sees the question as the app sent it, except that it asks as
 * `host` where one is given.
 */
export function relaysTo(port: number, host?: string): LoopbackAnswer {
  return (request, response) => {
    const headers = endToEnd(request.headers);
    if (host !== undefined) headers.host = host;
    const upstream = send(
      { host: "127.0.0.1", port, method: request.method, path: request.url, headers, agent: false },
      (incoming) => {
        response.writeHead(incoming.statusCode ?? 502, endToEnd(incoming.headers));
        incoming.pipe(response);
      },
    );
    upstream.on("error", () => void response.writeHead(502).end());
    request.pipe(upstream);
  };
}

/** Nothing like the stack: a server that holds no token answers 404 to whatever it is asked. */
export const answersNothing: LoopbackAnswer = (_request, response) => {
  response.writeHead(404).end("Not found");
};
