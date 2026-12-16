import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ComputerRef, ProcessEvent } from "@rakazo/adapter-kit";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { McpSession } from "../../../mcp/mcp-transport.js";
import { RemoteRequestSentError } from "../../../mcp/remote-mcp.js";
import { WUYING_MCP_URL } from "./wuying-computer.js";
import { WuyingMcpTools, wuyingGateway } from "./wuying-mcp.js";
import { WuyingSandboxProvider } from "./wuying-sandbox.js";

const signal = new AbortController().signal;
const token = "fake-gateway-token";
const url = "https://gateway.example.test/mcp";
const tools = () => new WuyingMcpTools({ url, token });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Wuying gateway credential handling", () => {
  it("does not propagate transport errors that echo credentials", async () => {
    const connect = vi
      .spyOn(McpSession.prototype, "connectRemote")
      .mockRejectedValue(new Error(token));
    const unreachable = tools().call("env_get", {}, signal);
    await expect(unreachable).rejects.toThrow("The computer gateway could not be reached");
    await expect(unreachable).rejects.not.toHaveProperty("cause");
    connect.mockResolvedValue({ transport: "streamable-http", usedFallback: false });
    vi.spyOn(McpSession.prototype, "callTool").mockRejectedValue(new Error(token));
    vi.spyOn(McpSession.prototype, "close").mockResolvedValue(undefined);
    const unanswered = tools().call("env_get", {}, signal);
    await expect(unanswered).rejects.toThrow("The computer did not answer env_get");
    await expect(unanswered).rejects.not.toHaveProperty("cause");
  });

  it("keeps only the not_found code from a tool error, with no echoed body or token", async () => {
    vi.spyOn(McpSession.prototype, "connectRemote").mockResolvedValue({
      transport: "streamable-http",
      usedFallback: false,
    });
    const call = vi.spyOn(McpSession.prototype, "callTool").mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: token }],
      structuredContent: { error: { code: "not_found", message: token } },
    });
    await expect(tools().call("fs_info", {}, signal)).rejects.toMatchObject({
      code: "not_found",
      message: "fs_info failed",
    });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("Wuying gateway reconnection", () => {
  const connected = { transport: "streamable-http", usedFallback: false } as const;
  const response = { content: [], structuredContent: { data: { ready: true } } };
  const closed = () => new McpError(ErrorCode.ConnectionClosed, "Connection closed");

  beforeEach(() => vi.useFakeTimers());

  function gateway() {
    const connect = vi.spyOn(McpSession.prototype, "connectRemote").mockResolvedValue(connected);
    const call = vi.spyOn(McpSession.prototype, "callTool").mockResolvedValue(response);
    const close = vi.spyOn(McpSession.prototype, "close").mockResolvedValue(undefined);
    const open = vi.spyOn(McpSession.prototype, "open", "get").mockReturnValue(true);
    return { connect, call, close, open, client: tools() };
  }

  it.each([WUYING_MCP_URL, `${WUYING_MCP_URL}/`, url])(
    "routes fixed credentials to the tools served at %s",
    async (mcpUrl) => {
      const { call } = gateway();
      const gatewayToken = vi.fn();
      const client = wuyingGateway(
        { mcpUrl, mcpToken: token, desktopId: "ecd-fake", endUserId: "example" },
        { gatewayToken },
      );
      const args = { name: "HOME" };
      await client.call("env_get", args, signal);
      const tool = "wuying-system-tool__env_get";
      expect(call.mock.calls[0]?.slice(0, 2)).toEqual(
        mcpUrl === url
          ? [tool, args]
          : ["call_resource_tool", { resource_id: "ecd-fake", tool, args }],
      );
      expect(gatewayToken).not.toHaveBeenCalled();
    },
  );

  it("signs each session in with the token of the moment", async () => {
    const { connect, call } = gateway();
    let issued = 0;
    const client = new WuyingMcpTools({ url, token: async () => ({ token: `token-${++issued}` }) });
    // The gateway refuses a token a newer one replaced. Nothing reached the desktop, so even
    // a command is sent again, on a session opened with the current token.
    call.mockRejectedValueOnce(new StreamableHTTPError(401, "Unauthorized"));
    const command = client.call("process_exec", {}, signal);
    await vi.advanceTimersByTimeAsync(500);
    await command;
    expect(connect.mock.calls.map(([options]) => options.headerPolicy?.headers)).toEqual([
      { Authorization: "Bearer token-1" },
      { Authorization: "Bearer token-2" },
    ]);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("runs a desktop tool through Wuying's gateway by asking, then confirming", async () => {
    const { connect, call } = gateway();
    const client = new WuyingMcpTools({
      url,
      token: async () => ({ token }),
      desktopId: "ecd-fake",
    });
    const asked = {
      resource_id: "ecd-fake",
      tool: "wuying-system-tool__fs_write",
      args: { path: "a" },
    };
    call.mockResolvedValueOnce({
      content: [],
      structuredContent: { confirmation_required: true, confirm_token: "once" },
    });
    expect(await client.call("fs_write", { path: "a" }, signal)).toMatchObject({
      data: { ready: true },
    });
    expect(call.mock.calls.map(([name, sent]) => [name, sent])).toEqual([
      ["call_resource_tool", asked],
      ["call_resource_tool", { ...asked, confirm_token: "once" }],
    ]);
    // An answer that asks for nothing is the tool's own.
    call.mockClear();
    await client.call("env_get", {}, signal);
    expect(call).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("connects again when the connection to the gateway is dropped while it is made", async () => {
    const { client, connect, call } = gateway();
    connect.mockRejectedValueOnce(
      new RemoteRequestSentError("Could not reach gateway.example.test: socket disconnected"),
    );
    const read = client.call("process_exec", {}, signal);
    await vi.advanceTimersByTimeAsync(500);
    await read;
    expect(connect).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("gives a token issued a moment ago two more tries before giving up", async () => {
    const { connect } = gateway();
    const client = new WuyingMcpTools({ url, token: async () => ({ token }) });
    connect.mockRejectedValue(new StreamableHTTPError(401, "Unauthorized"));
    const refused = expect(client.call("env_get", {}, signal)).rejects.toThrow(
      "The computer gateway could not be reached",
    );
    await vi.advanceTimersByTimeAsync(1_500);
    await refused;
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it("asks again when the gateway cannot reach the desktop, unless a command may have run", async () => {
    const { call } = gateway();
    const client = new WuyingMcpTools({
      url,
      token: async () => ({ token }),
      desktopId: "ecd-fake",
    });
    const confirmation = (id: string) => ({
      content: [],
      structuredContent: { confirmation_required: true, confirm_token: id },
    });
    const unreachable = {
      isError: true,
      content: [{ type: "text" as const, text: "The tunnel to the cloud desktop failed." }],
    };
    const confirmed = () => call.mock.calls.filter(([, sent]) => sent?.confirm_token).length;

    // A read that was confirmed and then lost is asked for and confirmed once more.
    call
      .mockResolvedValueOnce(confirmation("first"))
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(confirmation("second"));
    const read = client.call("fs_info", { path: "a" }, signal);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await read).toMatchObject({ data: { ready: true } });
    expect(confirmed()).toBe(2);

    // A command refused before its confirmation has not run, so it is asked again.
    call
      .mockClear()
      .mockResolvedValueOnce(unreachable)
      .mockResolvedValueOnce(confirmation("third"));
    const asked = client.call("process_exec", {}, signal);
    await vi.advanceTimersByTimeAsync(1_000);
    await asked;
    expect(confirmed()).toBe(1);

    // Refused after its confirmation, it may have run: the failure is the answer.
    call
      .mockClear()
      .mockResolvedValueOnce(confirmation("fourth"))
      .mockResolvedValueOnce(unreachable);
    await expect(client.call("process_exec", {}, signal)).rejects.toThrow("process_exec failed");
    expect(call).toHaveBeenCalledTimes(2);

    // A refusal that repeats is the answer, too.
    call.mockClear().mockResolvedValue(unreachable);
    const lost = expect(client.call("fs_info", { path: "a" }, signal)).rejects.toThrow(
      "fs_info failed",
    );
    await vi.advanceTimersByTimeAsync(4_000);
    await lost;
    // Three tries, then the gateway is asked which desktops it knows, to have this one's
    // MCP service checked; it names none here, so nothing more is sent.
    expect(call).toHaveBeenCalledTimes(4);
  });

  it("replaces a session whose token is due between calls, never under one", async () => {
    const { connect, call, close } = gateway();
    vi.setSystemTime(1_000);
    const client = new WuyingMcpTools({
      url,
      token: async () => ({ token, renewAt: Date.now() + 60_000 }),
    });
    await client.call("env_get", {}, signal);
    const running = deferred<typeof response>();
    call.mockReturnValueOnce(running.promise);
    const command = client.call("process_exec", {}, signal);
    await vi.advanceTimersByTimeAsync(60_000);
    // Due, but a command is still running on the session.
    await client.call("env_get", {}, signal);
    expect(connect).toHaveBeenCalledTimes(1);
    running.resolve(response);
    await command;
    await client.call("env_get", {}, signal);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("says why no token could be had, in the control plane's own words", async () => {
    const { connect } = gateway();
    const client = new WuyingMcpTools({
      url,
      token: async () => {
        throw new Error(
          "Wuying GetLatestThirdAppAccessToken: the AccessKey is not allowed this action",
        );
      },
    });
    await expect(client.call("env_get", {}, signal)).rejects.toThrow("is not allowed this action");
    expect(connect).not.toHaveBeenCalled();
  });

  it("keeps the shared connection when one call is refused", async () => {
    const { client, connect, call, close } = gateway();
    call.mockRejectedValueOnce(new McpError(ErrorCode.InvalidParams, "bad path"));
    await expect(client.call("fs_write", {}, signal)).rejects.toThrow(
      "The computer did not answer fs_write",
    );
    await client.call("env_get", {}, signal);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it.each([
    closed(),
    new StreamableHTTPError(404, "Session expired"),
    new TypeError("fetch failed"),
  ])("reconnects a read after a lost session and reuses its replacement (%s)", async (error) => {
    const { client, connect, call, close } = gateway();
    call.mockRejectedValueOnce(error);
    const recovered = expect(client.call("fs_info", {}, signal)).resolves.toMatchObject({
      data: { ready: true },
    });
    await vi.advanceTimersByTimeAsync(500);
    await recovered;
    await client.call("env_get", {}, signal);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(call.mock.contexts[0]).not.toBe(call.mock.contexts[1]);
    expect(call.mock.contexts[1]).toBe(call.mock.contexts[2]);
  });

  it("retries a temporary handshake failure before sending a command once", async () => {
    const { client, connect, call } = gateway();
    connect.mockRejectedValueOnce(new StreamableHTTPError(502, token));
    const recovered = expect(client.call("process_exec", {}, signal)).resolves.toMatchObject({
      data: { ready: true },
    });
    await vi.advanceTimersByTimeAsync(500);
    await recovered;
    expect(connect).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it.each([
    "process_exec",
    "app_start",
    "app_stop",
    "fs_write",
    "fs_mkdir",
    "fs_delete",
    "input_mouse",
    "input_keyboard",
    "input_text",
    "window_update",
  ])("does not repeat %s after its response is lost", async (tool) => {
    const { client, connect, call, close } = gateway();
    call.mockRejectedValueOnce(closed());
    await expect(client.call(tool, {}, signal)).rejects.toThrow(
      `The computer did not answer ${tool}`,
    );
    expect(call).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    await client.call("env_get", {}, signal);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("keeps retrying a gateway that refuses connections for a few seconds, then gives up", async () => {
    const { client, connect, call } = gateway();
    for (let i = 0; i < 4; i++) connect.mockRejectedValueOnce(new TypeError("fetch failed"));
    const recovered = expect(client.call("process_exec", {}, signal)).resolves.toMatchObject({
      data: { ready: true },
    });
    await vi.advanceTimersByTimeAsync(8_000);
    await recovered;
    expect(connect).toHaveBeenCalledTimes(5);
    expect(call).toHaveBeenCalledTimes(1);

    connect.mockRejectedValue(new TypeError("fetch failed"));
    const failed = expect(tools().call("env_get", {}, signal)).rejects.toThrow(
      "The computer gateway could not be reached",
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await failed;
  });

  it("stops after one reconnect and keeps gateway credentials out of the error", async () => {
    const { client, connect, call } = gateway();
    call.mockRejectedValue(new StreamableHTTPError(502, token));
    const request = client.call("fs_info", {}, signal);
    const failed = expect(request).rejects.toMatchObject({
      name: "SandboxUnresponsiveError",
      message: "The computer did not answer fs_info",
    });
    await vi.advanceTimersByTimeAsync(500);
    await failed;
    await expect(request).rejects.not.toHaveProperty("cause");
    expect(connect).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it.each([
    new StreamableHTTPError(401, token),
    new StreamableHTTPError(403, token),
    new McpError(ErrorCode.InvalidParams, token),
  ])("does not retry an authorization or protocol rejection (%s)", async (error) => {
    const { client, connect, call } = gateway();
    call.mockRejectedValueOnce(error);
    await expect(client.call("fs_info", {}, signal)).rejects.toThrow(
      "The computer did not answer fs_info",
    );
    expect(connect).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("discards a failed session even when that request was cancelled", async () => {
    const { client, connect, call, close } = gateway();
    const controller = new AbortController();
    const reason = new Error("Request cancelled");
    call.mockImplementationOnce(async () => {
      controller.abort(reason);
      throw closed();
    });
    await expect(client.call("fs_info", {}, controller.signal)).rejects.toBe(reason);
    expect(close).toHaveBeenCalledTimes(1);
    await client.call("fs_info", {}, signal);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("cancels the reconnect delay without opening another connection", async () => {
    const { client, connect, call } = gateway();
    const controller = new AbortController();
    call.mockRejectedValueOnce(closed());
    const failed = expect(client.call("fs_info", {}, controller.signal)).rejects.toHaveProperty(
      "name",
      "AbortError",
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await failed;
    expect(connect).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("keeps startup independent when another session probing the same desktop closes", async () => {
    const { call, close } = gateway();
    const options = { url, token, desktopId: "ecd-fake" };
    const probe = new WuyingMcpTools(options);
    const active = new WuyingMcpTools(options);
    const cancel = new AbortController();
    const waiting = deferred<CallToolResult>();
    const offline: CallToolResult = {
      isError: true,
      content: [{ type: "text", text: "MCP_ENDPOINT_NOT_REGISTERED" }],
    };
    call
      .mockResolvedValueOnce(offline)
      .mockReturnValueOnce(waiting.promise)
      .mockResolvedValueOnce(offline)
      .mockResolvedValueOnce({
        content: [],
        structuredContent: {
          resources: [{ resource_id: options.desktopId, region_id: "cn-test" }],
        },
      });
    const checking = probe.call("env_get", {}, cancel.signal).finally(() => probe.close());
    await vi.advanceTimersByTimeAsync(0);
    const reading = active.call("fs_info", {}, signal);
    await vi.advanceTimersByTimeAsync(0);
    cancel.abort();
    await expect(checking).rejects.toHaveProperty("name", "AbortError");
    expect(close).toHaveBeenCalledTimes(1);
    waiting.resolve({ content: [] });
    await expect(reading).resolves.toMatchObject({ data: { ready: true } });
    expect(call.mock.calls.filter(([tool]) => tool === "list_authorised_resources")).toHaveLength(
      2,
    );
  });

  it("reopens an idle session that the server closed before sending a command", async () => {
    const { client, connect, call, close, open } = gateway();
    await client.call("env_get", {}, signal);
    open.mockReturnValueOnce(false);
    await client.call("process_exec", {}, signal);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.contexts[1]).not.toBe(call.mock.contexts[0]);
  });

  it("reconnects a read without cutting off a command on the same session", async () => {
    const { client, connect, call, close } = gateway();
    const running = deferred<typeof response>();
    call.mockReturnValueOnce(running.promise).mockRejectedValueOnce(new TypeError("fetch failed"));
    const command = client.call("process_exec", {}, signal);
    const read = client.call("fs_read", {}, signal);
    await vi.advanceTimersByTimeAsync(500);
    await read;
    expect(connect).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();
    running.resolve(response);
    await expect(command).resolves.toMatchObject({ data: { ready: true } });
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.contexts[0]).toBe(call.mock.contexts[0]);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("keeps the replacement when another call on the old session fails later", async () => {
    const { client, connect, call, close } = gateway();
    const oldResponse = deferred<never>();
    call.mockImplementationOnce(() => oldResponse.promise).mockRejectedValueOnce(closed());
    const oldRead = expect(client.call("env_get", {}, signal)).resolves.toMatchObject({
      data: { ready: true },
    });
    const recovered = expect(client.call("fs_info", {}, signal)).resolves.toMatchObject({
      data: { ready: true },
    });
    await vi.advanceTimersByTimeAsync(500);
    await recovered;
    oldResponse.reject(closed());
    // The replacement is already ready. A late failure needs no reconnect delay.
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toHaveBeenCalledTimes(4);
    await oldRead;
    expect(close).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(call.mock.contexts[2]).toBe(call.mock.contexts[3]);
  });
});

/** A command's result as the gateway sends it: marked an error unless it exited with zero. */
function commandResult(data: Record<string, unknown>): CallToolResult {
  const failed = data.exit_code !== 0;
  return {
    isError: failed,
    content: [{ type: "text", text: JSON.stringify(data) }],
    structuredContent: {
      data: { truncated: false, outcome_unknown: false, ...data, is_error: failed },
      tool: "process_exec",
    },
  };
}

describe("Wuying gateway command results", () => {
  function answer(result: CallToolResult) {
    vi.spyOn(McpSession.prototype, "connectRemote").mockResolvedValue({
      transport: "streamable-http",
      usedFallback: false,
    });
    vi.spyOn(McpSession.prototype, "callTool").mockResolvedValue(result);
    return tools().call("process_exec", { program: "/bin/sh", args: ["-c", "exit 3"] }, signal);
  }

  it("returns a command that exited non-zero with its output and exit code", async () => {
    const failed = { status: "completed", exit_code: 3, stdout: "out\n", stderr: "oops\n" };
    expect((await answer(commandResult(failed))).data).toMatchObject(failed);
  });

  it("returns a command that ran out of time", async () => {
    const result = await answer(
      commandResult({
        status: "timeout",
        exit_code: null,
        outcome_unknown: true,
        stdout: "",
        stderr: "",
      }),
    );
    expect(result.data).toMatchObject({ status: "timeout", exit_code: null });
  });

  it("still refuses a command the gateway could not run, without echoing its text", async () => {
    const refusals: CallToolResult[] = [
      {
        isError: true,
        content: [{ type: "text", text: token }],
        structuredContent: { error: { code: "invalid_arguments", message: token } },
      },
      // An error that carries no result.
      { isError: true, content: [{ type: "text", text: token }] },
      // A result beside an error is still an error.
      {
        isError: true,
        content: [],
        structuredContent: {
          data: { status: "completed", exit_code: 1 },
          error: { code: "internal", message: token },
        },
      },
    ];
    for (const refusal of refusals) {
      const refused = answer(refusal);
      await expect(refused).rejects.toMatchObject({ message: "process_exec failed" });
      await expect(refused).rejects.not.toHaveProperty("code", "not_found");
      vi.restoreAllMocks();
    }
  });

  it("keeps an error from any other tool a refusal", async () => {
    vi.spyOn(McpSession.prototype, "connectRemote").mockResolvedValue({
      transport: "streamable-http",
      usedFallback: false,
    });
    vi.spyOn(McpSession.prototype, "callTool").mockResolvedValue({
      isError: true,
      content: [],
      structuredContent: { data: { status: "completed" }, tool: "fs_write" },
    });
    await expect(tools().call("fs_write", {}, signal)).rejects.toThrow("fs_write failed");
  });
});

describe("Wuying computer through the gateway client", () => {
  const computer: ComputerRef = {
    id: "ecd-fake",
    botId: "bot",
    kind: "wuying",
    providerRef: "ecd-fake",
  };
  const ctx = { operationId: "1", traceId: "1", spaceId: "w", userId: "u", signal };

  /** A Linux or Windows desktop whose folders all exist and whose commands answer as scripted. */
  function desktop(
    os: "linux" | "win32",
    exec: (args: Record<string, unknown>) => Record<string, unknown>,
  ) {
    vi.spyOn(McpSession.prototype, "open", "get").mockReturnValue(true);
    const variables: Record<string, string> =
      os === "linux" ? { HOME: "/home/rakazo" } : { USERPROFILE: "C:\\Users\\rakazo" };
    vi.spyOn(McpSession.prototype, "connectRemote").mockResolvedValue({
      transport: "streamable-http",
      usedFallback: false,
    });
    vi.spyOn(McpSession.prototype, "callTool").mockImplementation(async (name, args = {}) => {
      const tool = name.replace("wuying-system-tool__", "");
      if (tool === "process_exec") return commandResult(exec(args));
      const data =
        tool === "env_get" ? { name: args.name, value: variables[String(args.name)] ?? null } : {};
      return { content: [], structuredContent: { data, tool } };
    });
    return new WuyingSandboxProvider(
      { desktopId: "ecd-fake", endUserId: "fake-user", regionId: "cn-hangzhou" },
      {
        desktopStatus: async () => "Running",
        startDesktop: async () => undefined,
        stopDesktop: async () => undefined,
        authCode: async () => "one-time-code",
        gatewayToken: async () => ({ token, renewAt: Number.MAX_SAFE_INTEGER }),
      },
      tools(),
    );
  }

  async function run(provider: WuyingSandboxProvider, argv: string[]) {
    const events: ProcessEvent[] = [];
    for await (const event of provider.execute(computer, { argv, timeoutMs: 30_000 }, ctx))
      events.push(event);
    return events;
  }

  it.each([
    ["linux", ["/bin/sh", "-c", "echo out; echo oops >&2; exit 3"]],
    ["win32", ["cmd", "/c", "echo out& exit 3"]],
  ] as const)("gives a bot the output and exit code of a failed command (%s)", async (os, argv) => {
    const provider = desktop(os, () => ({
      status: "completed",
      exit_code: 3,
      stdout: "out\n",
      stderr: "oops\n",
    }));
    expect(await run(provider, [...argv])).toEqual([
      { type: "stdout", data: "out\n" },
      { type: "stderr", data: "oops\n" },
      { type: "exit", code: 3 },
    ]);
  });

  it("reports a command the gateway stopped for running out of time", async () => {
    const provider = desktop("linux", () => ({
      status: "timeout",
      exit_code: null,
      outcome_unknown: true,
      stdout: "",
      stderr: "",
    }));
    expect(await run(provider, ["sleep", "60"])).toEqual([
      { type: "stderr", data: "command timed out" },
      { type: "exit", code: 124 },
    ]);
  });

  it.each(["linux", "win32"] as const)(
    "fails a write whose pieces do not join, for the script's own reason (%s)",
    async (os) => {
      const scripts: string[] = [];
      const provider = desktop(os, (args) => {
        const script = String((args.args as string[]).at(-1));
        scripts.push(script);
        // The join is the script that checks the hash; the cleanup after it succeeds.
        return /sha256sum|Get-FileHash/.test(script)
          ? {
              status: "completed",
              exit_code: 1,
              stdout: "",
              stderr: "The file did not arrive whole\nAt line:1 char:300",
            }
          : { status: "completed", exit_code: 0, stdout: "", stderr: "" };
      });
      await expect(
        provider.writeFile(
          computer,
          { path: "out/big.bin", content: new Uint8Array(300 * 1024) },
          ctx,
        ),
      ).rejects.toThrow(/^The file did not arrive whole$/);
      // The pieces are still cleared away.
      expect(scripts).toHaveLength(2);
    },
  );

  it("fails a write whose file cannot be marked executable", async () => {
    const provider = desktop("linux", () => ({
      status: "completed",
      exit_code: 1,
      stdout: "",
      stderr: "chmod: changing permissions: Operation not permitted\n",
    }));
    await expect(
      provider.writeFile(
        computer,
        { path: "bin/tool", content: new Uint8Array(4), executable: true },
        ctx,
      ),
    ).rejects.toThrow("Operation not permitted");
  });
});
