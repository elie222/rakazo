import { describe, expect, it, vi } from "vitest";
import type { Deferred } from "../primitives/async.test-support.js";
import { deferred, flush } from "../primitives/async.test-support.js";
import {
  createMcpAppHost,
  MCP_APP_SHELL_HTML,
  mcpAppCardHeight,
  mcpAppContentSecurityPolicy,
  mcpAppDocument,
  mcpAppDomains,
  mcpAppMessageText,
  mcpAppModelContext,
  mcpAppShellDocument,
} from "./mcp-app.js";

describe("MCP app domains", () => {
  it("keeps public https origins and drops what could reach the person's network or Rakazo", () => {
    expect(
      mcpAppDomains(
        [
          "https://api.weather.example",
          "https://*.tiles.example:8443",
          "HTTPS://CDN.Example.com/",
          "http://plain.example",
          "https://*",
          "https://*.example",
          "https://localhost",
          "https://printer.local",
          "https://metadata.google.internal",
          "https://10.0.0.1",
          "https://[::1]",
          "https://intranet",
          "https://cdn.example.com/path",
          "https://app.rakazo.example",
          "https://*.rakazo.example",
          "javascript:alert(1)",
          "'unsafe-eval'",
          42,
        ],
        "resource",
        ["app.rakazo.example"],
      ),
    ).toEqual([
      "https://api.weather.example",
      "https://*.tiles.example:8443",
      "https://cdn.example.com",
    ]);
  });

  it("allows secure sockets only for connections", () => {
    expect(mcpAppDomains(["wss://live.example.com"], "connect")).toEqual([
      "wss://live.example.com",
    ]);
    expect(mcpAppDomains(["wss://live.example.com"], "resource")).toEqual([]);
  });

  it("caps how many origins one app can declare", () => {
    const many = Array.from({ length: 50 }, (_, index) => `https://cdn${index}.example.com`);
    expect(mcpAppDomains(many, "resource")).toHaveLength(32);
  });
});

describe("MCP app content policy", () => {
  it("allows nothing beyond inline code when the app declared no origins", () => {
    const policy = mcpAppContentSecurityPolicy(undefined);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("script-src 'unsafe-inline';");
    expect(policy).toContain("frame-src 'none'");
    expect(policy).toContain("form-action 'none'");
    expect(policy).not.toContain("https:");
  });

  it("adds declared origins to the matching directives only", () => {
    const policy = mcpAppContentSecurityPolicy({
      connectDomains: ["https://api.example.com"],
      resourceDomains: ["https://cdn.example.com", "https://localhost"],
    });
    expect(policy).toContain("connect-src https://api.example.com");
    expect(policy).toContain("script-src 'unsafe-inline' https://cdn.example.com");
    expect(policy).toContain("img-src data: blob: https://cdn.example.com");
    expect(policy).not.toContain("localhost");
    expect(policy).toContain("frame-src 'none'");
  });

  it("puts the policy before any of the app's own markup", () => {
    const app = mcpAppDocument(
      "<!doctype html><html><head><script>alert(1)</script></head><body>Hi</body></html>",
      undefined,
    );
    expect(app.head).toMatch(
      /^<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="default-src 'none';/,
    );
    expect(app.body).toBe("<html><head><script>alert(1)</script></head><body>Hi</body></html>");
  });
});

describe("MCP app shell", () => {
  it("embeds the app for a one-document WebView without letting it close the script", () => {
    const shell = mcpAppShellDocument({ head: "<meta>", body: "</script><b> </b>" });
    expect(shell).toContain('window.__rakazoApp={"head":"\\u003cmeta>"');
    expect(shell).not.toContain("</script><b>");
    expect(shell).toContain("\\u2028");
    // Minified code is full of `$&` and `$'`, which a string replacement would expand.
    const code = '<script>a.replace(/x/, "$&$\'$`")</script>';
    expect(mcpAppShellDocument({ head: "", body: code })).toContain(
      JSON.stringify(code).replace(/</g, "\\u003c"),
    );
    expect(MCP_APP_SHELL_HTML).toContain("<!--rakazo-app-boot-->");
    expect(MCP_APP_SHELL_HTML).toContain('sandbox="allow-scripts allow-forms"');
    expect(MCP_APP_SHELL_HTML).not.toContain("allow-same-origin");
  });
});

describe("MCP app host", () => {
  function host(allow = true) {
    const sent: Array<Record<string, unknown>> = [];
    const openLink = vi.fn();
    const offerMessage = vi.fn();
    const onHeight = vi.fn();
    const allowAction = vi.fn(() => allow);
    const session = createMcpAppHost({
      input: { city: "Lisbon" },
      result: { content: [], structuredContent: { high: 23 } },
      hostContext: { theme: "dark" },
      csp: { connectDomains: ["https://api.example.com"] },
      send: (message) => sent.push(message as Record<string, unknown>),
      allowAction,
      openLink,
      offerMessage,
      onHeight,
    });
    return { session, sent, openLink, offerMessage, onHeight, allowAction };
  }

  it("answers initialize, then sends the call's input and result only once the view is ready", () => {
    const { session, sent } = host();
    session.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/initialize",
      params: { protocolVersion: "2026-01-26", appInfo: { name: "a", version: "1" } },
    });
    expect(sent).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        result: {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "rakazo", version: "1.0.0" },
          hostCapabilities: {
            openLinks: {},
            message: { text: {} },
            sandbox: { csp: { connectDomains: ["https://api.example.com"] } },
          },
          hostContext: { theme: "dark" },
        },
      },
    ]);
    session.updateContext({ theme: "light" });
    expect(sent).toHaveLength(1);

    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    expect(sent.slice(1)).toEqual([
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input",
        params: { arguments: { city: "Lisbon" } },
      },
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { content: [], structuredContent: { high: 23 } },
      },
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "light" },
      },
    ]);
  });

  it.each(["tools/call", "resources/read", "ui/update-model-context", "sampling/createMessage"])(
    "refuses %s from the view",
    (method) => {
      const { session, sent, allowAction } = host();
      session.receive({ jsonrpc: "2.0", id: "x", method, params: { name: "delete_everything" } });
      expect(sent).toEqual([
        { jsonrpc: "2.0", id: "x", error: { code: -32601, message: "Method not found" } },
      ]);
      expect(allowAction).not.toHaveBeenCalled();
    },
  );

  it("calls a tool on the app's server, saying whether a gesture covers the call", async () => {
    const calls: Array<[string, Record<string, unknown>, boolean]> = [];
    const callTool = async (name: string, args: Record<string, unknown>, gesture: boolean) => {
      calls.push([name, args, gesture]);
      if (name === "blocked") throw new Error("A Block rule stops this app's action.");
      return { content: [{ type: "text", text: "Approved" }] };
    };
    let allow = false;
    const sent: Array<Record<string, unknown>> = [];
    const session = createMcpAppHost({
      input: {},
      result: { content: [] },
      hostContext: {},
      send: (message) => sent.push(message as Record<string, unknown>),
      allowAction: () => allow,
      openLink: () => {},
      offerMessage: () => {},
      onHeight: () => {},
      callTool,
    });
    session.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    expect(sent[0]).toMatchObject({ result: { hostCapabilities: { serverTools: {} } } });
    session.receive({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "status" } });
    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });

    session.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status" } });
    allow = true;
    session.receive({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: 7 } });
    const approve = { name: "approve", arguments: { token: "t" } };
    session.receive({ jsonrpc: "2.0", id: 4, method: "tools/call", params: approve });
    session.receive({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "blocked" } });
    await flush();
    expect(calls).toEqual([
      ["status", {}, false],
      ["approve", { token: "t" }, true],
      ["blocked", {}, true],
    ]);
    const approved = { content: [{ type: "text", text: "Approved" }] };
    expect(sent.filter((message) => "id" in message).slice(1)).toEqual([
      { jsonrpc: "2.0", id: 6, error: { code: -32000, message: "Tool call before initialize" } },
      { jsonrpc: "2.0", id: 3, error: { code: -32602, message: "Invalid tool call" } },
      { jsonrpc: "2.0", id: 2, result: approved },
      { jsonrpc: "2.0", id: 4, result: approved },
      {
        jsonrpc: "2.0",
        id: 5,
        error: { code: -32000, message: "A Block rule stops this app's action." },
      },
    ]);
  });

  it("answers no tool call once torn down after it started, for the frame may show another document", async () => {
    const calls = [deferred<Record<string, unknown>>(), deferred<Record<string, unknown>>()];
    const pending: Array<Deferred<Record<string, unknown>>> = [];
    const sent: Array<Record<string, unknown>> = [];
    const session = createMcpAppHost({
      input: {},
      result: { content: [] },
      hostContext: {},
      send: (message) => sent.push(message as Record<string, unknown>),
      allowAction: () => true,
      openLink: () => {},
      offerMessage: () => {},
      onHeight: () => {},
      callTool: () => {
        const next = calls.shift();
        if (!next) throw new Error("unexpected call");
        pending.push(next);
        return next.promise;
      },
    });
    // Torn down before the view starts, as React's strict mode does, it still answers.
    session.teardown();
    session.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    session.receive({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "approve" } });
    pending[0]?.resolve({ content: [] });
    await flush();
    expect(sent.filter((message) => message.id === 2)).toHaveLength(1);

    session.receive({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "approve" } });
    session.teardown();
    pending[1]?.resolve({ content: [] });
    await flush();
    expect(sent.filter((message) => message.id === 3)).toEqual([]);
  });

  it("limits the calls a view makes without a gesture", async () => {
    const pending: Array<Deferred<Record<string, unknown>>> = [];
    const gestures: boolean[] = [];
    let allow = false;
    const sent: Array<Record<string, unknown>> = [];
    const session = createMcpAppHost({
      input: {},
      result: { content: [] },
      hostContext: {},
      send: (message) => sent.push(message as Record<string, unknown>),
      allowAction: () => allow,
      openLink: () => {},
      offerMessage: () => {},
      onHeight: () => {},
      callTool: (_name, _args, gesture) => {
        gestures.push(gesture);
        const call = deferred<Record<string, unknown>>();
        pending.push(call);
        return call.promise;
      },
    });
    session.receive({ jsonrpc: "2.0", id: 0, method: "ui/initialize", params: {} });
    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    sent.length = 0;
    const status = (id: number) =>
      session.receive({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "status" } });
    const tooMany = (id: number) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: "Too many tool calls" },
    });

    status(1);
    status(2);
    status(3);
    allow = true;
    status(4);
    expect(gestures).toEqual([false, false, true]);
    expect(sent).toEqual([tooMany(3)]);

    allow = false;
    for (const call of pending) call.resolve({ content: [] });
    await flush();
    for (let id = 5; id < 13; id += 1) {
      status(id);
      for (const call of pending) call.resolve({ content: [] });
      await flush();
    }
    status(13);
    expect(gestures.filter((gesture) => !gesture)).toHaveLength(10);
    expect(sent.at(-1)).toEqual(tooMany(13));
  });

  it("opens a web link and offers a message only when a gesture vouches for it", () => {
    const allowed = host(true);
    allowed.session.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url: "https://example.com/forecast" },
    });
    allowed.session.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "ui/message",
      params: { role: "user", content: [{ type: "text", text: "Plan  lunch\non Sat" }] },
    });
    expect(allowed.openLink).toHaveBeenCalledWith("https://example.com/forecast");
    expect(allowed.offerMessage).toHaveBeenCalledWith("Plan lunch on Sat");
    expect(allowed.sent.map((message) => message.result)).toEqual([{}, {}]);

    const denied = host(false);
    denied.session.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url: "https://example.com" },
    });
    denied.session.receive({
      jsonrpc: "2.0",
      id: 2,
      method: "ui/message",
      params: { role: "user", content: { type: "text", text: "Send it" } },
    });
    expect(denied.openLink).not.toHaveBeenCalled();
    expect(denied.offerMessage).not.toHaveBeenCalled();
    expect(denied.sent.map((message) => (message.error as { message: string }).message)).toEqual([
      "Link opening denied",
      "Message sending denied",
    ]);
  });

  it("never opens a non-web link, even after a gesture", () => {
    const { session, sent, openLink, allowAction } = host(true);
    session.receive({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url: "javascript:alert(document.cookie)" },
    });
    expect(openLink).not.toHaveBeenCalled();
    expect(allowAction).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ error: { message: "Invalid URL" } });
  });

  it("follows the view's reported height", () => {
    const { session, onHeight } = host();
    session.receive({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { width: 500, height: 312 },
    });
    session.receive({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height: Number.NaN },
    });
    expect(onHeight).toHaveBeenCalledTimes(1);
    expect(onHeight).toHaveBeenCalledWith(312);
  });

  it("folds a card for a zero height and clamps any other", () => {
    expect(mcpAppCardHeight(0, 80, 640)).toBeNull();
    expect(mcpAppCardHeight(0.4, 80, 640)).toBe(80);
    expect(mcpAppCardHeight(312.2, 80, 640)).toBe(313);
    expect(mcpAppCardHeight(900, 80, 640)).toBe(640);
  });

  it("ignores oversized messages from the view", () => {
    const { session, sent } = host();
    session.receive({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(70_000) } });
    expect(sent).toEqual([]);
  });

  it("asks an initialized view to tear down, and nothing before that", () => {
    const { session, sent } = host();
    session.teardown();
    expect(sent).toEqual([]);
    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    session.teardown();
    expect(sent.at(-1)).toMatchObject({ method: "ui/resource-teardown", params: {} });
  });
});

describe("MCP app model context", () => {
  function host(keep: (context: string) => Promise<void>) {
    const sent: Array<Record<string, unknown>> = [];
    const allowAction = vi.fn(() => false);
    const updateModelContext = vi.fn(keep);
    const session = createMcpAppHost({
      input: {},
      result: {},
      hostContext: {},
      send: (message) => sent.push(message as Record<string, unknown>),
      allowAction,
      openLink: vi.fn(),
      offerMessage: vi.fn(),
      updateModelContext,
      onHeight: vi.fn(),
    });
    return { session, sent, allowAction, updateModelContext };
  }
  const update = (id: number, params: unknown) => ({
    jsonrpc: "2.0",
    id,
    method: "ui/update-model-context",
    params,
  });

  it("keeps what the view says without a gesture, says so at initialize and skips a repeat", async () => {
    const { session, sent, allowAction, updateModelContext } = host(async () => undefined);
    session.receive({ jsonrpc: "2.0", id: 0, method: "ui/initialize", params: {} });
    expect(sent[0]).toMatchObject({
      result: { hostCapabilities: { updateModelContext: { text: {}, structuredContent: {} } } },
    });
    const params = {
      content: [{ type: "text", text: " Approved the job. " }],
      structuredContent: { jobId: "job-7" },
    };
    session.receive(update(1, params));
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    session.receive(update(2, params));
    expect(updateModelContext.mock.calls).toEqual([['Approved the job.\n{"jobId":"job-7"}']]);
    expect(sent.slice(1)).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, result: {} },
    ]);
    expect(allowAction).not.toHaveBeenCalled();
  });

  it("refuses malformed or oversized context, and says when it could not be kept", async () => {
    const { session, sent, updateModelContext } = host(async () => {
      throw new Error("offline");
    });
    session.receive(update(1, { content: "not blocks" }));
    session.receive(update(2, { content: [{ type: "text", text: "x".repeat(4_001) }] }));
    session.receive(update(3, { structuredContent: ["not", "an", "object"] }));
    expect(updateModelContext).not.toHaveBeenCalled();
    session.receive(update(4, { content: [{ type: "text", text: "ok" }] }));
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(sent.map((message) => (message.error as { message?: string })?.message)).toEqual([
      "Invalid content format",
      "Invalid content format",
      "Invalid content format",
      "Context update denied",
    ]);
  });

  it("saves one update at a time, and only the newest of those that waited", async () => {
    const saves = [deferred(), deferred()];
    const { session, sent, updateModelContext } = host(
      () => saves[updateModelContext.mock.calls.length - 1]!.promise,
    );
    const text = (value: string) => ({ content: [{ type: "text", text: value }] });
    session.receive(update(1, text("one")));
    session.receive(update(2, text("two")));
    session.receive(update(3, text("three")));
    expect(updateModelContext.mock.calls).toEqual([["one"]]);
    expect(sent).toEqual([{ jsonrpc: "2.0", id: 2, result: {} }]);
    saves[0]!.resolve();
    await vi.waitFor(() => expect(updateModelContext).toHaveBeenCalledTimes(2));
    expect(updateModelContext.mock.calls[1]).toEqual(["three"]);
    saves[1]!.resolve();
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent.map((message) => message.id)).toEqual([2, 1, 3]);
  });

  it("keeps a context saved after teardown but answers no one", async () => {
    const save = deferred();
    const { session, sent, updateModelContext } = host(() => save.promise);
    session.receive({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    session.receive({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    sent.length = 0;
    session.receive(update(2, { content: [{ type: "text", text: "Job job-7 started." }] }));
    session.teardown();
    save.resolve();
    await flush();
    expect(updateModelContext).toHaveBeenCalledWith("Job job-7 started.");
    expect(sent.filter((message) => message.id === 2)).toEqual([]);
  });

  it("clears the context when the view sends nothing", () => {
    expect(mcpAppModelContext({})).toBe("");
    expect(mcpAppModelContext({ content: [{ type: "image", data: "abc" }] })).toBe("");
  });
});

describe("MCP app message text", () => {
  it("takes the text blocks of a user message, on one line and bounded", () => {
    expect(
      mcpAppMessageText({
        role: "user",
        content: [
          { type: "text", text: "Hello" },
          { type: "image", data: "..." },
        ],
      }),
    ).toBe("Hello");
    expect(mcpAppMessageText({ role: "assistant", content: { type: "text", text: "x" } })).toBe(
      null,
    );
    expect(mcpAppMessageText({ role: "user", content: [] })).toBe(null);
    expect(
      mcpAppMessageText({ role: "user", content: { type: "text", text: "x".repeat(2001) } }),
    ).toBe(null);
  });
});
