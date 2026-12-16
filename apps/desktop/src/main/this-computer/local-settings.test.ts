import { deferred } from "@rakazo/core/test-async";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalComputerChoice,
  requestLocalComputerResources,
  saveLocalComputerHost,
} from "./local-settings.js";

const target = { origin: "http://127.0.0.1:5173", token: "ab".repeat(32) };
describe("native computer host transport", () => {
  it("uses only the local capability and refuses a remote origin", async () => {
    const request = vi.fn(async () => new Response('{"ok":true}'));
    await saveLocalComputerHost(target, "this-mac", request);
    expect(request).toHaveBeenCalledWith(
      `${target.origin}/api/desktop-settings/computer-host`,
      expect.objectContaining({
        credentials: "omit",
        redirect: "error",
        body: '{"computerHost":"this-mac"}',
      }),
    );
    request.mockClear();
    await expect(
      saveLocalComputerHost({ ...target, origin: "https://example.test" }, "this-mac", request),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it("reports an unsuccessful save so native main can revoke a newly granted permission", async () => {
    await expect(
      saveLocalComputerHost(target, "this-mac", async () => new Response("", { status: 403 })),
    ).rejects.toThrow("Could not save local computer choice");
  });
});

describe("native local computer resources transport", () => {
  const resources = {
    memoryGb: 4,
    cpus: 2,
    screenTimeoutSeconds: 60,
    autoRecovery: false,
  } as const;
  const state = {
    defaults: resources,
    inheritedCount: 2,
    overriddenMemoryGb: 8,
    hostMemoryGb: 16,
    reservedMemoryGb: 4,
  };

  it("reads, writes and resets through the loopback local capability with the OS token", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(state)));
    await expect(requestLocalComputerResources(target, {}, request)).resolves.toEqual(state);
    expect(request).toHaveBeenLastCalledWith(
      `${target.origin}/api/desktop-settings/local-resources`,
      expect.objectContaining({
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: expect.objectContaining({
          "content-type": "application/json",
          "x-rakazo-local-settings-token": target.token,
        }),
        body: "{}",
      }),
    );
    await expect(requestLocalComputerResources(target, { resources }, request)).resolves.toEqual(
      state,
    );
    expect(JSON.parse(vi.mocked(request).mock.calls.at(-1)?.[1]?.body as string)).toEqual({
      resources,
    });
    await requestLocalComputerResources(target, { resources: null }, request);
    expect(JSON.parse(vi.mocked(request).mock.calls.at(-1)?.[1]?.body as string)).toEqual({
      resources: null,
    });
    await expect(
      requestLocalComputerResources(target, { resources: undefined }, request),
    ).resolves.toEqual(state);
    expect(vi.mocked(request).mock.calls.at(-1)?.[1]?.body).toBe("{}");
  });

  it("round-trips nonpreset provider values through the renderer bridge", async () => {
    const providerDefaults = {
      memoryGb: 3.5,
      cpus: 3,
      screenTimeoutSeconds: 30,
      autoRecovery: true,
    } as const;
    const providerState = {
      ...state,
      defaults: providerDefaults,
      overriddenMemoryGb: 3.5,
    };
    const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(providerState)));
    await expect(requestLocalComputerResources(target, {}, request)).resolves.toEqual(
      providerState,
    );
    await expect(
      requestLocalComputerResources(target, { resources: providerDefaults }, request),
    ).resolves.toEqual(providerState);
    expect(JSON.parse(vi.mocked(request).mock.calls.at(-1)?.[1]?.body as string)).toEqual({
      resources: providerDefaults,
    });
  });

  it("never sends the token to a non-loopback address or accepts malformed settings", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response(JSON.stringify(state)));
    for (const origin of [
      "https://example.test",
      "http://192.168.1.20:5173",
      "http://127.0.0.1:5173/",
      "not a url",
    ]) {
      await expect(
        requestLocalComputerResources({ ...target, origin }, {}, request),
      ).rejects.toThrow();
    }
    for (const input of [
      null,
      "write",
      [],
      { resources: { ...resources, memoryGb: 0 } },
      { resources: { ...resources, memoryGb: -1 } },
      { resources: { ...resources, cpus: 0 } },
      { resources: { ...resources, cpus: -1 } },
      { resources: { ...resources, cpus: 1.5 } },
      { resources: { ...resources, screenTimeoutSeconds: 0 } },
      { resources: { ...resources, screenTimeoutSeconds: 10 } },
      { resources: { ...resources, extra: true } },
      { resources: {}, extra: true },
    ]) {
      await expect(requestLocalComputerResources(target, input, request)).rejects.toThrow(
        "Invalid local computer resources",
      );
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("returns null when the local instance does not offer local resources", async () => {
    for (const status of [403, 404, 405, 501]) {
      await expect(
        requestLocalComputerResources(target, {}, async () => new Response("", { status })),
      ).resolves.toBeNull();
    }
  });

  it("rejects other failures and server payloads without leaking the token", async () => {
    for (const status of [401, 500]) {
      const error = await requestLocalComputerResources(
        target,
        {},
        async () => new Response(`{"token":"${target.token}"}`, { status }),
      ).catch((caught: Error) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(target.token);
    }
    for (const payload of [
      { ...state, defaults: { ...resources, memoryGb: 0 } },
      { ...state, defaults: { ...resources, cpus: 1.5 } },
      { ...state, defaults: { ...resources, token: target.token } },
      { ...state, inheritedCount: -1 },
      { ...state, inheritedCount: 1.5 },
      { ...state, overriddenMemoryGb: -1 },
      { ...state, hostMemoryGb: "16" },
      { ...state, reservedMemoryGb: -1 },
      { ...state, reservedMemoryGb: 1.5 },
      { ...state, reservedMemoryGb: Number.MAX_SAFE_INTEGER + 1 },
      { ...state, reservedMemoryGb: "4" },
      { ...state, reservedMemoryGb: undefined },
      {},
    ]) {
      await expect(
        requestLocalComputerResources(
          target,
          {},
          async () => new Response(JSON.stringify(payload)),
        ),
      ).rejects.toThrow("Invalid local computer resources response");
    }
    await expect(
      requestLocalComputerResources(target, {}, async () => new Response("not json")),
    ).rejects.toThrow("Invalid local computer resources response");
    const leaked = await requestLocalComputerResources(
      target,
      {},
      async () => new Response(JSON.stringify({ ...state, token: target.token })),
    );
    expect(leaked).toEqual(state);
    expect(Object.keys(leaked ?? {})).toEqual([
      "defaults",
      "inheritedCount",
      "overriddenMemoryGb",
      "hostMemoryGb",
      "reservedMemoryGb",
    ]);
  });
});

describe("local computer choice", () => {
  it("ends native access before the save finishes and refreshes once both settle", async () => {
    const events: string[] = [];
    const save = deferred();
    const choice = createLocalComputerChoice({
      save: async (host) => {
        events.push(`save ${host}`);
        await save.promise;
      },
      revoke: async () => {
        events.push("revoke");
      },
      settled: () => events.push("settled"),
    });
    const revoking = choice.revoke();
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["revoke", "save docker"]);
    save.resolve();
    await revoking;
    expect(events).toEqual(["revoke", "save docker", "settled"]);
  });

  it("refreshes and reports a failed save", async () => {
    const settled = vi.fn();
    const choice = createLocalComputerChoice({
      save: async () => {
        throw new Error("Local server is unavailable");
      },
      revoke: async () => undefined,
      settled,
    });
    await expect(choice.revoke()).rejects.toThrow("Local server is unavailable");
    expect(settled).toHaveBeenCalledOnce();
  });

  it("saves a revoke after a grant still saving", async () => {
    const saved: string[] = [];
    const grant = deferred();
    const choice = createLocalComputerChoice({
      save: async (host) => {
        if (host === "this-mac") await grant.promise;
        saved.push(host);
      },
      revoke: async () => undefined,
      settled: () => undefined,
    });
    const granting = choice.persist("this-mac");
    const revoking = choice.revoke();
    grant.resolve();
    await Promise.all([granting, revoking]);
    expect(saved).toEqual(["this-mac", "docker"]);
  });
});
