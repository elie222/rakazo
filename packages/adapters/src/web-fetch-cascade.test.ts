import type {
  AdapterContext,
  BrowserProvider,
  ComputerRef,
  WebProvider,
} from "@rakazo/adapter-kit";
import { describe, expect, it, vi } from "vitest";
import { CombinedWebProvider } from "./combined-web.js";
import { webFetchFromTool } from "./web-tools.js";

const context: AdapterContext = {
  operationId: "op-1",
  spaceId: "space-1",
  userId: "user-1",
  traceId: "trace-1",
  signal: new AbortController().signal,
};

const computer: ComputerRef = {
  id: "bot-1",
  botId: "bot-1",
  kind: "docker",
  providerRef: "bot-1",
};

function stubWeb(fetchImpl: WebProvider["fetch"]): WebProvider {
  return {
    describe: () => ({
      id: "stub",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { search: false, fetch: true, readability: true },
    }),
    search: async () => [],
    fetch: fetchImpl,
  };
}

function stubBrowser(navigateImpl: BrowserProvider["navigate"]): BrowserProvider {
  return {
    describe: () => ({
      id: "molipanda",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { page: true, refs: true, keyless: true },
    }),
    navigate: navigateImpl,
    snapshot: async () => ({ url: "", title: "", tree: "", elements: [] }),
    act: async () => ({ ok: true, completed: 0, url: "", title: "" }),
  };
}

describe("web_fetch 3-tier cascade (Monid -> normal HTTP -> browser)", () => {
  it("falls back from empty Monid fetch to normal HTTP fetch", async () => {
    const primary = stubWeb(async () => ({
      url: "https://example.com",
      finalUrl: "https://example.com",
      title: "",
      text: "   ",
      truncated: false,
      totalChars: 0,
    }));
    const fallback = stubWeb(async () => ({
      url: "https://example.com",
      finalUrl: "https://example.com",
      title: "Example Domain",
      text: "Normal HTTP content",
      truncated: false,
      totalChars: 19,
    }));
    const combined = new CombinedWebProvider({ primary, fallback });

    const res = await webFetchFromTool(combined, context, { url: "https://example.com" });
    expect(res).toMatchObject({
      source: "fallback",
      title: "Example Domain",
      text: "Normal HTTP content",
    });
  });

  it("falls back to MoliPanda browser when both Monid and normal HTTP fetch fail", async () => {
    const primary = stubWeb(async () => {
      throw new Error("Monid failed");
    });
    const fallback = stubWeb(async () => {
      throw new Error("HTTP 403 Forbidden");
    });
    const navigate = vi.fn(async () => ({
      url: "https://example.com/",
      title: "Example Rendered",
      tree: '- heading "Example Rendered"\n- paragraph: Loaded via browser',
      elements: [],
    }));
    const combined = new CombinedWebProvider({ primary, fallback });

    const res = await webFetchFromTool(
      combined,
      context,
      { url: "https://example.com" },
      { browser: stubBrowser(navigate), computer },
    );

    expect(navigate).toHaveBeenCalledOnce();
    expect(res).toMatchObject({
      source: "browser",
      title: "Example Rendered",
      finalUrl: "https://example.com/",
    });
    expect("text" in res && res.text).toContain("Loaded via browser");
  });

  it("falls back to MoliPanda browser when HTTP returns an empty JS-only shell", async () => {
    const fallback = stubWeb(async () => ({
      url: "https://example.com",
      finalUrl: "https://example.com",
      title: "",
      text: "",
      truncated: false,
      totalChars: 0,
    }));
    const navigate = vi.fn(async () => ({
      url: "https://example.com/",
      title: "SPA App",
      tree: "- main: Rendered client content",
      elements: [],
    }));
    const combined = new CombinedWebProvider({ fallback });

    const res = await webFetchFromTool(
      combined,
      context,
      { url: "https://example.com" },
      { browser: stubBrowser(navigate), computer },
    );

    expect(navigate).toHaveBeenCalledOnce();
    expect(res).toMatchObject({
      source: "browser",
      title: "SPA App",
    });
    expect("text" in res && res.text).toContain("Rendered client content");
  });
});
