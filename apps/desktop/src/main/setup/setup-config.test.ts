import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOCAL_WEB_URL,
  desktopStackImageTag,
  isLoopbackAliasOfManagedStack,
  isRakazoHealth,
  managedLocalOpenUrl,
  maySendDesktopStackToken,
  normalizeServerUrl,
  openCheckout,
  PROBE_RESPONSE_LIMIT_BYTES,
  parseSetupInput,
  parseStoredServers,
  parseStoredSetup,
  probeFailureMessage,
  RAKAZO_CLOUD_URL,
  readProbeJson,
  resolveStartupTarget,
  safeExternalUrl,
  serializeSetup,
  serverHeadersFor,
  serversAfterSwitch,
  servesBundledRenderer,
  sessionPartitionForServerUrl,
} from "./setup-config.js";

describe("server address normalization", () => {
  it("assumes http locally and https for a bare public host", () => {
    expect(normalizeServerUrl("127.0.0.1:5173")).toBe("http://127.0.0.1:5173");
    expect(normalizeServerUrl("localhost:5173")).toBe("http://localhost:5173");
    expect(normalizeServerUrl("192.168.1.20:3100")).toBe("http://192.168.1.20:3100");
    expect(normalizeServerUrl("rakazo.example.com")).toBe("https://rakazo.example.com");
  });

  it("keeps an explicit secure scheme and port but stores only the origin", () => {
    expect(normalizeServerUrl("https://rakazo.example.com")).toBe("https://rakazo.example.com");
    expect(normalizeServerUrl("https://rakazo.example.com:8443/team")).toBe(
      "https://rakazo.example.com:8443",
    );
  });

  it("trims surrounding space, trailing slashes, queries, and fragments", () => {
    expect(normalizeServerUrl("  http://127.0.0.1:5173/  ")).toBe("http://127.0.0.1:5173");
    expect(normalizeServerUrl("http://127.0.0.1:5173///")).toBe("http://127.0.0.1:5173");
    expect(normalizeServerUrl("http://127.0.0.1:5173/?next=/bots#top")).toBe(
      "http://127.0.0.1:5173",
    );
  });

  it("rejects cleartext public servers but permits private-network development", () => {
    expect(normalizeServerUrl("http://rakazo.example.com")).toBeNull();
    expect(normalizeServerUrl("http://10.0.0.8:3100")).toBe("http://10.0.0.8:3100");
    expect(normalizeServerUrl("http://[fd00::1]:3100")).toBe("http://[fd00::1]:3100");
    expect(normalizeServerUrl("100.101.102.103:3100")).toBe("http://100.101.102.103:3100");
  });

  it("rejects cleartext link-local addresses used by cloud metadata endpoints", () => {
    expect(normalizeServerUrl("http://169.254.169.254")).toBeNull();
    expect(normalizeServerUrl("http://169.254.1.1:80")).toBeNull();
    expect(normalizeServerUrl("http://[fe80::1]:3100")).toBeNull();
    expect(normalizeServerUrl("http://100.100.100.200")).toBeNull();
    expect(normalizeServerUrl("http://[fd00:ec2::254]")).toBeNull();
    // fd::1 is 00fd::1, not unique-local.
    expect(normalizeServerUrl("http://[fd::1]:3100")).toBeNull();
    // HTTPS to link-local still normalizes; the health probe must match Rakazo.
    expect(normalizeServerUrl("https://169.254.169.254")).toBe("https://169.254.169.254");
  });

  it.each(["", "   ", "not a url", "ftp://example.com", "file:///etc/passwd", "http://"])(
    "rejects an address that cannot reach a Rakazo server (%s)",
    (value) => {
      expect(normalizeServerUrl(value)).toBeNull();
    },
  );

  it("rejects embedded credentials rather than writing them to disk", () => {
    expect(normalizeServerUrl("https://user:secret@rakazo.example.com")).toBeNull();
  });
});

describe("managed local open URL", () => {
  it("returns the authenticated managed origin when the request matches", () => {
    expect(managedLocalOpenUrl(`${DEFAULT_LOCAL_WEB_URL}/`, DEFAULT_LOCAL_WEB_URL)).toBe(
      DEFAULT_LOCAL_WEB_URL,
    );
    expect(managedLocalOpenUrl("http://127.0.0.1:5199", "http://127.0.0.1:5199/path?x=1")).toBe(
      "http://127.0.0.1:5199",
    );
  });

  it("accepts the configured origin exactly, wherever the stack answers", () => {
    expect(managedLocalOpenUrl("http://10.0.0.8:3100/", "http://10.0.0.8:3100")).toBe(
      "http://10.0.0.8:3100",
    );
    expect(managedLocalOpenUrl("https://rakazo.lan:8443", "https://rakazo.lan:8443")).toBe(
      "https://rakazo.lan:8443",
    );
  });

  it("rejects a different loopback origin even when both are local", () => {
    expect(managedLocalOpenUrl("http://127.0.0.1:5199", DEFAULT_LOCAL_WEB_URL)).toBeNull();
    expect(managedLocalOpenUrl("http://localhost:5173", DEFAULT_LOCAL_WEB_URL)).toBeNull();
    expect(managedLocalOpenUrl("https://rakazo.example.com", DEFAULT_LOCAL_WEB_URL)).toBeNull();
  });
});

describe("loopback alias of the managed local stack", () => {
  const STACK = "http://127.0.0.1:45173";

  it("accepts loopback spellings of the stack's origin as candidates", () => {
    expect(isLoopbackAliasOfManagedStack("http://localhost:45173", STACK)).toBe(true);
    expect(isLoopbackAliasOfManagedStack("http://[::1]:45173", STACK)).toBe(true);
    expect(isLoopbackAliasOfManagedStack("http://127.0.0.2:45173", STACK)).toBe(true);
    expect(isLoopbackAliasOfManagedStack("http://LOCALHOST:45173/bots", STACK)).toBe(true);
    expect(isLoopbackAliasOfManagedStack("localhost:45173", STACK)).toBe(true);
  });

  it("is never the configured origin itself, which is matched exactly instead", () => {
    expect(isLoopbackAliasOfManagedStack(STACK, STACK)).toBe(false);
    expect(isLoopbackAliasOfManagedStack(`${STACK}/`, STACK)).toBe(false);
    expect(isLoopbackAliasOfManagedStack("http://10.0.0.8:3100", "http://10.0.0.8:3100")).toBe(
      false,
    );
  });

  it("rejects a different port or scheme, or a host outside loopback", () => {
    expect(isLoopbackAliasOfManagedStack("http://localhost:5173", STACK)).toBe(false);
    // No port is the scheme's default port, not the stack's.
    expect(isLoopbackAliasOfManagedStack("http://localhost", STACK)).toBe(false);
    expect(isLoopbackAliasOfManagedStack("https://localhost:45173", STACK)).toBe(false);
    expect(isLoopbackAliasOfManagedStack("http://192.168.1.5:45173", STACK)).toBe(false);
    // A trailing dot is not the loopback name.
    expect(isLoopbackAliasOfManagedStack("http://localhost.:45173", STACK)).toBe(false);
  });

  it("requires the configured origin to be on loopback too", () => {
    expect(isLoopbackAliasOfManagedStack("http://localhost:3100", "http://10.0.0.8:3100")).toBe(
      false,
    );
  });

  it("rejects values that are not server addresses", () => {
    expect(isLoopbackAliasOfManagedStack("not a url", STACK)).toBe(false);
    expect(isLoopbackAliasOfManagedStack(STACK, "not a url")).toBe(false);
  });
});

describe("desktop stack token transport", () => {
  it("allows HTTPS and loopback HTTP only", () => {
    expect(maySendDesktopStackToken("https://rakazo.example.com")).toBe(true);
    expect(maySendDesktopStackToken("http://127.0.0.1:5173")).toBe(true);
    expect(maySendDesktopStackToken("http://localhost:5173")).toBe(true);
    expect(maySendDesktopStackToken("http://10.0.0.8:5173")).toBe(false);
    expect(maySendDesktopStackToken("http://rakazo.local:5173")).toBe(false);
  });
});

describe("saved setup", () => {
  it("round-trips through the on-disk format", () => {
    const setup = { mode: "existing", serverUrl: "https://rakazo.example.com" } as const;
    expect(parseStoredSetup(serializeSetup(setup))).toEqual(setup);
  });

  it("normalizes the address it reads back", () => {
    expect(parseStoredSetup('{"mode":"new","serverUrl":"127.0.0.1:5173/"}')).toEqual({
      mode: "new",
      serverUrl: "http://127.0.0.1:5173",
    });
  });

  it.each([
    ["not json", "{oops"],
    ["a non-object", '"nope"'],
    ["an unknown mode", '{"mode":"other","serverUrl":"http://127.0.0.1:5173"}'],
    ["a missing address", '{"mode":"new"}'],
    ["an unusable address", '{"mode":"new","serverUrl":"ftp://example.com"}'],
  ])("discards %s so setup runs again", (_label, raw) => {
    expect(parseStoredSetup(raw)).toBeNull();
  });

  it("rejects an untrusted payload that is not a setup", () => {
    expect(parseSetupInput(null)).toBeNull();
    expect(parseSetupInput({ mode: "new", serverUrl: 5173 })).toBeNull();
  });

  it("keeps the new-instance choice on this computer", () => {
    expect(parseSetupInput({ mode: "new", serverUrl: "http://192.168.1.20:3100" })).toBeNull();
    expect(parseSetupInput({ mode: "existing", serverUrl: "http://192.168.1.20:3100" })).toEqual({
      mode: "existing",
      serverUrl: "http://192.168.1.20:3100",
    });
  });

  it("saves Rakazo Cloud as an existing server under the exact origin setup matches", () => {
    // The setup window recognizes a saved Cloud choice by comparing against this constant.
    expect(normalizeServerUrl(RAKAZO_CLOUD_URL)).toBe(RAKAZO_CLOUD_URL);
    expect(parseSetupInput({ mode: "existing", serverUrl: RAKAZO_CLOUD_URL })).toEqual({
      mode: "existing",
      serverUrl: RAKAZO_CLOUD_URL,
    });
    expect(parseSetupInput({ mode: "new", serverUrl: RAKAZO_CLOUD_URL })).toBeNull();
    expect(servesBundledRenderer(RAKAZO_CLOUD_URL, false)).toBe(false);
  });
});

describe("server request headers", () => {
  const access = { "CF-Access-Client-Id": "id.access", "CF-Access-Client-Secret": "secret" };
  const setup = {
    mode: "existing",
    serverUrl: "https://rakazo.example.com",
    headers: access,
  } as const;

  it("saves headers for an existing server and drops an empty set", () => {
    expect(parseStoredSetup(serializeSetup(setup))).toEqual(setup);
    expect(
      parseSetupInput({ mode: "existing", serverUrl: "https://rakazo.example.com", headers: {} }),
    ).toEqual({ mode: "existing", serverUrl: "https://rakazo.example.com" });
  });

  it("refuses headers Rakazo owns and headers for a new local instance", () => {
    expect(parseSetupInput({ ...setup, headers: { Cookie: "a=b" } })).toBeNull();
    expect(parseSetupInput({ ...setup, headers: "x: y" })).toBeNull();
    expect(
      parseSetupInput({ mode: "new", serverUrl: "http://127.0.0.1:5173", headers: access }),
    ).toBeNull();
  });

  it("adds them only to the saved server, websockets included", () => {
    expect(serverHeadersFor("https://rakazo.example.com/rpc/me", setup)).toEqual(access);
    expect(serverHeadersFor("wss://rakazo.example.com/novnc/websockify", setup)).toEqual(access);
    expect(serverHeadersFor("https://rakazo.example.com.evil/rpc", setup)).toEqual({});
    expect(serverHeadersFor("http://rakazo.example.com/rpc", setup)).toEqual({});
    expect(serverHeadersFor("https://accounts.example.com/", setup)).toEqual({});
    expect(serverHeadersFor("not a url", setup)).toEqual({});
    expect(serverHeadersFor("https://rakazo.example.com/", null)).toEqual({});
  });
});

describe("startup target", () => {
  const saved = { mode: "existing", serverUrl: "https://rakazo.example.com" } as const;

  it("opens Rakazo Cloud on a first launch", () => {
    expect(resolveStartupTarget({})).toEqual({
      kind: "app",
      url: RAKAZO_CLOUD_URL,
      source: "cloud",
    });
    expect(resolveStartupTarget({ saved: null })).toMatchObject({ source: "cloud" });
  });

  it("opens the saved instance on later launches", () => {
    expect(resolveStartupTarget({ saved })).toEqual({
      kind: "app",
      url: "https://rakazo.example.com",
      source: "saved",
    });
  });

  it("lets RAKAZO_WEB_URL point the shell anywhere without touching saved setup", () => {
    expect(resolveStartupTarget({ envUrl: "http://127.0.0.1:4321", saved })).toEqual({
      kind: "app",
      url: "http://127.0.0.1:4321",
      source: "env",
    });
  });

  it("ignores an empty RAKAZO_WEB_URL", () => {
    expect(resolveStartupTarget({ envUrl: "   ", saved }).kind).toBe("app");
    expect(resolveStartupTarget({ envUrl: "   ", saved })).toMatchObject({ source: "saved" });
  });

  it("re-runs setup when forced, even with saved configuration", () => {
    expect(resolveStartupTarget({ saved, forceSetup: true })).toEqual({ kind: "setup" });
  });

  it("re-runs setup when the saved address is unusable", () => {
    expect(resolveStartupTarget({ saved: { mode: "new", serverUrl: "nope://x" } })).toEqual({
      kind: "setup",
    });
    expect(
      resolveStartupTarget({
        saved: { mode: "new", serverUrl: "http://192.168.1.20:3100" },
      }),
    ).toEqual({ kind: "setup" });
  });
});

describe("bundled renderer eligibility", () => {
  it("overlays the bundle only for the managed loopback stack", () => {
    expect(servesBundledRenderer(DEFAULT_LOCAL_WEB_URL, true)).toBe(true);
    expect(servesBundledRenderer("http://localhost:5173", true)).toBe(true);
    expect(servesBundledRenderer("http://127.0.0.1:5173/app", true)).toBe(true);
    expect(servesBundledRenderer("http://[::1]:45173", true)).toBe(true);
    expect(servesBundledRenderer("https://127.0.0.1:45173", true)).toBe(true);
    expect(servesBundledRenderer("http://rakazo.localhost:5173", true)).toBe(true);
    expect(servesBundledRenderer(DEFAULT_LOCAL_WEB_URL, false)).toBe(false);
    expect(servesBundledRenderer("http://127.0.0.1:3100", false)).toBe(false);
    expect(servesBundledRenderer("https://rakazo.example.com", true)).toBe(false);
    expect(servesBundledRenderer("https://rakazo.example.com:8443", true)).toBe(false);
    expect(servesBundledRenderer("http://192.168.1.20:3100", true)).toBe(false);
    expect(servesBundledRenderer("http://10.0.0.8:3100", true)).toBe(false);
    expect(servesBundledRenderer("http://rakazo.local:3100", true)).toBe(false);
    expect(servesBundledRenderer("data:text/html,<p>fixture</p>", true)).toBe(false);
    expect(servesBundledRenderer("nonsense", true)).toBe(false);
  });
});

describe("remote-content isolation", () => {
  it("uses a stable, opaque session partition per server origin", () => {
    const first = sessionPartitionForServerUrl("https://one.example.com/path");
    expect(first).toBe(sessionPartitionForServerUrl("https://one.example.com/other"));
    expect(first).not.toBe(sessionPartitionForServerUrl("https://one.example.com:8443"));
    expect(first).toMatch(/^persist:rakazo-[a-f0-9]{24}$/);
    expect(first).not.toContain("one.example.com");
    expect(sessionPartitionForServerUrl("data:text/html,fixture")).toBeNull();
  });

  it("rejects non-web checkout links and reports OS launch failures", async () => {
    const launched: string[] = [];
    const launch = async (url: string) => {
      launched.push(url);
      throw new Error("No browser");
    };
    expect(await openCheckout("file:///local", launch)).toBe(false);
    expect(await openCheckout("sms:+15550001111", launch)).toBe(false);
    expect(await openCheckout("https://checkout.example/session", launch)).toBe(false);
    expect(launched).toEqual(["https://checkout.example/session"]);
    expect(await openCheckout("https://checkout.example/session", async () => {})).toBe(true);
  });

  it("opens only web URLs and strict E.164 SMS drafts outside Electron", () => {
    expect(safeExternalUrl("https://example.com/docs")).toBe("https://example.com/docs");
    expect(safeExternalUrl("http://192.168.1.20:3100/docs")).toBe("http://192.168.1.20:3100/docs");
    expect(safeExternalUrl("sms:+15550001111?&body=ABCD-2345")).toBe(
      "sms:+15550001111?&body=ABCD-2345",
    );
    expect(safeExternalUrl("sms:+15550001111?&body=bad;arg")).toBeNull();
    expect(safeExternalUrl("sms://evil.example.com")).toBeNull();
    expect(safeExternalUrl("mailto:person@example.com")).toBeNull();
    expect(safeExternalUrl("file:///etc/passwd")).toBeNull();
  });
});

describe("Rakazo health response", () => {
  it("requires the public RPC health contract", () => {
    expect(isRakazoHealth({ json: { ok: true, version: "0.1.0" } })).toBe(true);
    expect(isRakazoHealth({ json: { ok: true } })).toBe(false);
    expect(isRakazoHealth({ ok: true, version: "0.1.0" })).toBe(false);
  });
});

describe("managed stack response", () => {
  it("returns only a non-empty authenticated image tag", () => {
    expect(desktopStackImageTag({ ok: true, imageTag: "v0.2.0" })).toBe("v0.2.0");
    expect(desktopStackImageTag({ ok: true, imageTag: "" })).toBeNull();
    expect(desktopStackImageTag({ ok: false, imageTag: "v0.2.0" })).toBeNull();
    expect(desktopStackImageTag({ json: { ok: true, imageTag: "v0.2.0" } })).toBeNull();
  });

  it("parses a bounded JSON probe response", async () => {
    await expect(readProbeJson(Response.json({ ok: true }))).resolves.toEqual({ ok: true });
  });

  it("rejects a declared oversized response without waiting for cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const response = new Response(new ReadableStream({ cancel }), {
      headers: { "content-length": String(PROBE_RESPONSE_LIMIT_BYTES + 1) },
    });

    await expect(readProbeJson(response)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects a streamed oversized response without waiting for cancellation", async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(PROBE_RESPONSE_LIMIT_BYTES + 1));
        },
        cancel,
      }),
    );

    await expect(readProbeJson(response)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });
});

describe("probe failures", () => {
  it.each([
    ["TimeoutError", "Timed out reaching that address."],
    ["AbortError", "Timed out reaching that address."],
  ])("explains %s", (name, expected) => {
    const error = new Error("stopped");
    error.name = name;
    expect(probeFailureMessage(error)).toBe(expected);
  });

  it.each([
    ["net::ERR_CONNECTION_REFUSED", "Nothing is listening at that address yet."],
    ["net::ERR_NAME_NOT_RESOLVED", "That host could not be found."],
    ["net::ERR_CERT_AUTHORITY_INVALID", "The server's HTTPS certificate was rejected."],
    ["something else entirely", "Could not reach that address."],
  ])("explains %s", (message, expected) => {
    expect(probeFailureMessage(new Error(message))).toBe(expected);
  });
});

describe("saved servers", () => {
  const cloud = { mode: "existing" as const, serverUrl: RAKAZO_CLOUD_URL };
  const team = {
    mode: "existing" as const,
    serverUrl: "https://rakazo.example.com",
    headers: { "CF-Access-Client-Id": "id" },
  };
  const local = { mode: "new" as const, serverUrl: "http://127.0.0.1:45173" };

  it("reads a file saved before the list existed as having no other servers", () => {
    const raw = serializeSetup(team);
    expect(parseStoredSetup(raw)).toEqual(team);
    expect(parseStoredServers(raw)).toEqual([]);
  });

  it("keeps the server left first, with its headers, and never lists the current one", () => {
    const servers = serversAfterSwitch(team, [cloud], cloud);
    expect(servers).toEqual([team]);
    const raw = serializeSetup(cloud, servers);
    expect(parseStoredSetup(raw)).toEqual(cloud);
    expect(parseStoredServers(raw)).toEqual([team]);
  });

  it("never lists this computer, which setup has to start", () => {
    expect(serversAfterSwitch(local, [team], cloud)).toEqual([team]);
  });
});
