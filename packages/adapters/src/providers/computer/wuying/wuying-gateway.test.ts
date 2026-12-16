import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callWuyingDesktopTool } from "./wuying-gateway.js";

const DESKTOP = "ecd-fake";
/** What the gateway says when it cannot reach the desktop: an error with no structured content. */
const refusal: CallToolResult = {
  isError: true,
  content: [{ type: "text", text: "the tunnel to the cloud desktop failed" }],
};
const ran = (data: unknown): CallToolResult => ({ content: [], structuredContent: { data } });

/**
 * Wuying's gateway: a desktop tool runs only when its call comes back with the token the first
 * call answered, which works once. `answers` are given in order, in place of what it would say.
 */
function gateway(answers: Array<CallToolResult | undefined> = []) {
  const issued = new Set<string>();
  const sent: Array<[string, Record<string, unknown>]> = [];
  let asked = 0;
  const call = vi.fn(async (tool: string, args: Record<string, unknown>) => {
    sent.push([tool, args]);
    const scripted = answers.shift();
    if (scripted) return scripted;
    const { confirm_token: confirm, ...rest } = args;
    if (typeof confirm !== "string" || !issued.delete(confirm)) {
      const token = `confirm-${++asked}`;
      issued.add(token);
      const structuredContent = { confirmation_required: true, confirm_token: token };
      return { content: [], structuredContent };
    }
    return ran(rest);
  });
  return { call, sent };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Lets the waits before further tries pass. */
async function settled<T>(pending: Promise<T>) {
  await vi.advanceTimersByTimeAsync(10_000);
  return pending;
}

describe("a desktop tool run through Wuying's gateway", () => {
  it("does not report a malformed confirmation as a successful command", async () => {
    const { call } = gateway([
      { content: [], structuredContent: { confirmation_required: true, confirm_token: "" } },
    ]);
    await expect(
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__process_exec", {}),
    ).rejects.toThrow("Invalid gateway confirmation");
    expect(call).toHaveBeenCalledOnce();
  });

  it("is asked for, then sent again with the gateway's token, under its listed name", async () => {
    const { call, sent } = gateway();
    const result = await callWuyingDesktopTool(
      call,
      DESKTOP,
      "wuying-browser-tool__waiy_browser_go_to_url",
      { url: "https://example.test" },
    );
    const asked = {
      resource_id: DESKTOP,
      tool: "wuying-browser-tool__waiy_browser_go_to_url",
      args: { url: "https://example.test" },
    };
    expect(sent).toEqual([
      ["call_resource_tool", asked],
      ["call_resource_tool", { ...asked, confirm_token: "confirm-1" }],
    ]);
    expect(result).toEqual(ran(asked));
  });

  it("is asked again when the gateway refuses before anything ran", async () => {
    const { call, sent } = gateway([refusal]);
    const result = await settled(
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__shell_exec", { command: "ls" }),
    );
    expect(result.isError).toBeUndefined();
    // Refused, then asked and confirmed.
    expect(sent).toHaveLength(3);
  });

  it("is sent again after its confirmation only when it is a read", async () => {
    const read = gateway([undefined, refusal]);
    const reading = await settled(
      callWuyingDesktopTool(read.call, DESKTOP, "wuying-system-tool__fs_read", { path: "/a" }),
    );
    expect(reading.isError).toBeUndefined();
    expect(read.sent).toHaveLength(4);

    // A command may have run before the refusal, so the refusal is its answer.
    const command = gateway([undefined, refusal]);
    const running = await settled(
      callWuyingDesktopTool(command.call, DESKTOP, "wuying-system-tool__shell_exec", {}),
    );
    expect(running).toBe(refusal);
    expect(command.sent).toHaveLength(2);

    // So may a tool that is not one of the system reads, whatever its name ends with.
    const other = gateway([undefined, refusal]);
    const clicking = await settled(
      callWuyingDesktopTool(other.call, DESKTOP, "wuying-browser-tool__fs_read", {}),
    );
    expect(clicking).toBe(refusal);
  });

  it("rides out a refusal that lasts a few seconds", async () => {
    const { call } = gateway([refusal, refusal]);
    const pending = callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", {
      name: "HOME",
    });
    let done = false;
    void pending.then(() => {
      done = true;
    });
    // Asked again after one second, then after three more.
    await vi.advanceTimersByTimeAsync(3_900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect((await pending).isError).toBeUndefined();
  });

  it("answers with the refusal when the gateway refuses three times and cannot check the desktop", async () => {
    const { call, sent } = gateway([refusal, refusal, refusal, { content: [] }]);
    const result = await settled(
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", { name: "HOME" }),
    );
    expect(result).toBe(refusal);
    // Three tries, then the gateway's list of desktops, which did not name this one.
    expect(sent.map(([tool]) => tool)).toEqual([
      "call_resource_tool",
      "call_resource_tool",
      "call_resource_tool",
      "list_authorised_resources",
    ]);
  });
});

const notRegistered: CallToolResult = {
  isError: true,
  content: [
    { type: "text", text: "MCP_ENDPOINT_NOT_REGISTERED: Desktop MCP endpoint is not registered." },
  ],
};
const resources = (regionId: string): CallToolResult => ({
  content: [],
  structuredContent: { resources: [{ resource_id: DESKTOP, region_id: regionId }] },
});
const accepted: CallToolResult = { content: [], structuredContent: { status: "accepted" } };

describe("a desktop whose MCP service is not running", () => {
  it("is asked to start it, and the call is sent again once it runs", async () => {
    // Refused, the desktop's region read, the start accepted, refused once more, then it runs.
    const { call, sent } = gateway([notRegistered, resources("cn-test"), accepted, notRegistered]);
    const pending = callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__shell_exec", {
      command: "ls",
    });
    const result = await settled(pending);
    expect(result.isError).toBeUndefined();
    expect(sent.map(([tool]) => tool)).toEqual([
      "call_resource_tool",
      "list_authorised_resources",
      "call_control_tool",
      "call_resource_tool",
      "call_resource_tool",
      "call_resource_tool",
    ]);
    expect(sent[2]?.[1]).toEqual({
      tool: "wuying-manage-tool__run_mcp_check_command",
      args: { desktop_id: DESKTOP, region_id: "cn-test" },
    });
  });

  it("is also checked and started when the gateway keeps refusing without naming it", async () => {
    const { call, sent } = gateway([refusal, refusal, refusal, resources("cn-test"), accepted]);
    const result = await settled(
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__shell_exec", { command: "ls" }),
    );
    expect(result.isError).toBeUndefined();
    expect(sent.map(([tool]) => tool)).toEqual([
      "call_resource_tool",
      "call_resource_tool",
      "call_resource_tool",
      "list_authorised_resources",
      "call_control_tool",
      "call_resource_tool",
      "call_resource_tool",
    ]);
  });

  it("is not taken for the gateway's passing refusal, which is asked again at once", async () => {
    const { call, sent } = gateway([notRegistered, resources("cn-test"), accepted]);
    await settled(callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", {}));
    // One refusal, not the three tries a passing refusal gets, before the start is asked for.
    expect(sent.slice(0, 2).map(([tool]) => tool)).toEqual([
      "call_resource_tool",
      "list_authorised_resources",
    ]);
  });

  it("leaves the refusal as the answer when the gateway does not list the desktop", async () => {
    const { call, sent } = gateway([notRegistered, { content: [], structuredContent: {} }]);
    const result = await settled(
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", {}),
    );
    expect(result).toEqual(notRegistered);
    expect(sent).toHaveLength(2);
  });

  it("leaves the refusal as the answer when the service never comes up", async () => {
    const answers = [notRegistered, resources("cn-test"), accepted];
    const { call } = gateway([...answers, ...Array.from({ length: 8 }, () => notRegistered)]);
    const pending = callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", {});
    await vi.advanceTimersByTimeAsync(120_000);
    await expect(pending).resolves.toEqual(notRegistered);
  });

  it("is started once for calls made together", async () => {
    const { call, sent } = gateway();
    let running = false;
    call.mockImplementation(async (tool: string, args: Record<string, unknown>) => {
      sent.push([tool, args]);
      if (tool === "list_authorised_resources") return resources("cn-test");
      if (tool === "call_control_tool") {
        running = true;
        return accepted;
      }
      return running ? ran(args) : notRegistered;
    });
    const both = Promise.all([
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", { name: "HOME" }),
      callWuyingDesktopTool(call, DESKTOP, "wuying-system-tool__env_get", { name: "SHELL" }),
    ]);
    await settled(both);
    expect(sent.filter(([tool]) => tool === "call_control_tool")).toHaveLength(1);
  });

  it("lets a caller leave a shared startup without cancelling it for everyone", async () => {
    const waiting = deferred<CallToolResult>();
    const start = new AbortController();
    const gateway = vi.fn(async (tool: string, _args: unknown, _signal?: AbortSignal) => {
      if (tool === "list_authorised_resources") return waiting.promise;
      if (tool === "call_control_tool") return accepted;
      return ran({});
    });
    gateway.mockResolvedValueOnce(notRegistered).mockResolvedValueOnce(notRegistered);
    const first = callWuyingDesktopTool(gateway, DESKTOP, "read", {}, start.signal);
    const second = callWuyingDesktopTool(gateway, DESKTOP, "read", {});
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway).toHaveBeenCalledTimes(3);
    start.abort();
    expect(gateway.mock.calls[2]?.[2]?.aborted).toBe(false);
    await expect(first).rejects.toHaveProperty("name", "AbortError");
    waiting.resolve(resources("cn-test"));
    await expect(second).resolves.toEqual(ran({}));
    expect(gateway).toHaveBeenCalledTimes(5);
  });

  it("stops startup after the last caller leaves, even if a late response asks for confirmation", async () => {
    const waiting = deferred<CallToolResult>();
    const controller = new AbortController();
    const gateway = vi.fn(
      async (_tool: string, _args: unknown, _signal?: AbortSignal) => waiting.promise,
    );
    gateway.mockResolvedValueOnce(notRegistered).mockResolvedValueOnce(resources("cn-test"));
    const pending = callWuyingDesktopTool(gateway, DESKTOP, "read", {}, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await expect(pending).rejects.toHaveProperty("name", "AbortError");
    expect(gateway.mock.calls[2]?.[2]?.aborted).toBe(true);
    waiting.resolve({
      content: [],
      structuredContent: { confirmation_required: true, confirm_token: "once" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(gateway).toHaveBeenCalledTimes(3);
  });
});
