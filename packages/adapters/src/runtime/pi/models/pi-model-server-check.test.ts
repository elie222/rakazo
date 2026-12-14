import { createServer } from "node:http";
import type { AddressInfo, Server, Socket } from "node:net";
import { createServer as createTcpServer } from "node:net";
import { isTransientModelError } from "@autobots/adapter-kit";
import { normalizeRunError } from "@autobots/core";
import { deferred } from "@autobots/core/test-async";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withModelServerCheck } from "./pi-model-server-check.js";

const closers: Array<() => void> = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.restoreAllMocks();
  delete process.env.AUTOBOTS_LOCAL_MODELS_URL;
});

async function listen(server: Server): Promise<string> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  closers.push(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Records each request path and answers with `status`. */
async function answeringServer(status: number, headers: Record<string, string> = {}) {
  const paths: string[] = [];
  const host = await listen(
    createServer((request, response) => {
      paths.push(request.url ?? "");
      response.writeHead(status, headers).end();
    }),
  );
  return { host, paths };
}

/** Takes the connection and never answers, like a server whose replies a firewall drops. */
async function silentServer() {
  const connected = deferred();
  const host = await listen(createTcpServer(() => connected.resolve()));
  return { host, connected: connected.promise };
}

function connectTimeout(host: string) {
  return `Request timed out.: Connect Timeout Error (attempted address: ${host}, timeout: 30000ms) (UND_ERR_CONNECT_TIMEOUT)`;
}

function compatible(host: string) {
  return {
    provider: "openai-compatible",
    baseUrl: `http://${host}/v1`,
    allowPrivateEndpoint: true,
  };
}

/** The added line must not change how the run error reads or whether the run can be retried. */
function expectSameMeaning(error: string, checked: string) {
  const meaning = ({ summary, kind, recovery, status }: ReturnType<typeof normalizeRunError>) => ({
    summary,
    kind,
    recovery,
    status,
  });
  expect(meaning(normalizeRunError(checked))).toEqual(meaning(normalizeRunError(error)));
  expect(isTransientModelError(checked)).toBe(isTransientModelError(error));
}

describe("model server check", () => {
  it("adds that the server answered, without changing what the error means", async () => {
    const { host, paths } = await answeringServer(401);
    const error = connectTimeout(host);
    const checked = await withModelServerCheck(
      error,
      compatible(host),
      new AbortController().signal,
    );
    expect(checked).toBe(
      `${error}\nChecked again from inside Autobots: the server answered with response code 401.`,
    );
    expect(paths).toEqual(["/v1/models"]);
    expect(normalizeRunError(checked).summary).toBe(
      "Your model provider couldn't be reached. Check that it's running.",
    );
    expectSameMeaning(error, checked);
  });

  it("says the server did not answer in time", async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const { host, connected } = await silentServer();
    const checking = withModelServerCheck(
      connectTimeout(host),
      compatible(host),
      new AbortController().signal,
    );
    await connected;
    deadline.abort(new DOMException("The operation timed out.", "TimeoutError"));
    const checked = await checking;
    expect(checked).toBe(
      `${connectTimeout(host)}\nChecked again from inside Autobots: no answer within 8 seconds.`,
    );
    expect(timeout).toHaveBeenCalledWith(8_000);
    expectSameMeaning(connectTimeout(host), checked);
  });

  it("names why the request to the server failed", async () => {
    const server = createTcpServer();
    const host = await listen(server);
    await new Promise((resolve) => server.close(resolve));
    const checked = await withModelServerCheck(
      connectTimeout(host),
      compatible(host),
      new AbortController().signal,
    );
    expect(checked).toBe(
      `${connectTimeout(host)}\nChecked again from inside Autobots: the request failed (ECONNREFUSED).`,
    );
    expectSameMeaning(connectTimeout(host), checked);
  });

  it("checks the local model server the deployment configures, without following a redirect", async () => {
    const elsewhere = await answeringServer(200);
    const { host, paths } = await answeringServer(302, {
      location: `http://${elsewhere.host}/v1/models`,
    });
    process.env.AUTOBOTS_LOCAL_MODELS_URL = `http://${host}/v1`;
    expect(
      await withModelServerCheck(
        connectTimeout(host),
        { provider: "local" },
        new AbortController().signal,
      ),
    ).toBe(
      `${connectTimeout(host)}\nChecked again from inside Autobots: the server answered with response code 302.`,
    );
    expect(paths).toEqual(["/v1/models"]);
    expect(elsewhere.paths).toEqual([]);
  });

  it("counts a redirect the compatible route refuses as an answer, without following it", async () => {
    const elsewhere = await answeringServer(200);
    const { host, paths } = await answeringServer(302, {
      location: `http://${elsewhere.host}/v1/models`,
    });
    expect(
      await withModelServerCheck(
        connectTimeout(host),
        compatible(host),
        new AbortController().signal,
      ),
    ).toBe(
      `${connectTimeout(host)}\nChecked again from inside Autobots: the server answered with a redirect.`,
    );
    expect(paths).toEqual(["/v1/models"]);
    expect(elsewhere.paths).toEqual([]);
  });

  it("adds nothing when the run is cancelled during the check", async () => {
    const { host, connected } = await silentServer();
    const run = new AbortController();
    const checking = withModelServerCheck(connectTimeout(host), compatible(host), run.signal);
    await connected;
    run.abort();
    expect(await checking).toBe(connectTimeout(host));
  });

  it.each([
    [
      "a gateway that answered for an unreachable upstream",
      '{"error":{"message":"upstream connect error: Connection refused"}}',
      "openai-compatible",
    ],
    [
      "a streamed error object that carries a status",
      '{"code":"UND_ERR_CONNECT_TIMEOUT","status":500}',
      "openai-compatible",
    ],
    // Clients from before the check read it as unreachable only while it stands alone.
    ["a bare connection error", "Connection error.", "openai-compatible"],
    ["a hosted provider", connectTimeout("203.0.113.10:443"), "openai"],
  ])("leaves %s alone", async (_case, error, provider) => {
    const { host, paths } = await answeringServer(200);
    expect(
      await withModelServerCheck(
        error,
        { ...compatible(host), provider },
        new AbortController().signal,
      ),
    ).toBe(error);
    expect(paths).toEqual([]);
  });
});
