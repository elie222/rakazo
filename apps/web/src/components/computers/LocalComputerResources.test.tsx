// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type {
  LocalComputerResourcesState as GlobalState,
  LocalComputerResources,
  RakazoDesktop,
} from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import { toast } from "@rakazo/ui-web";
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
import { spaceChanged } from "../../lib/query/space-changes";
import {
  BotLocalComputerResources,
  LocalComputerResourcesSettings,
} from "./LocalComputerResources";

type BotState = { defaults: LocalComputerResources; override: LocalComputerResources | null };
type BotWrite = { botId: string; resources: LocalComputerResources | null };

const base: LocalComputerResources = { ...DEFAULT_LOCAL_COMPUTER_RESOURCES };
const custom: LocalComputerResources = {
  memoryGb: 6,
  cpus: 4,
  screenTimeoutSeconds: 60,
  autoRecovery: false,
};
const usingDefaults = "Using defaults: 2 GB memory, 2 CPUs, 30s screen timeout, Auto-recovery on";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  i18n.loadAndActivate({ locale: "en", messages: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete window.rakazoDesktop;
  vi.unstubAllGlobals();
});

async function settle() {
  for (let step = 0; step < 5; step++) await act(flush);
}

async function render(node: ReactNode) {
  await act(async () => root.render(<I18nProvider i18n={i18n}>{node}</I18nProvider>));
  await settle();
}

async function click(node: Element | null | undefined) {
  if (!node) throw new Error("Missing element");
  await act(async () => (node as HTMLElement).click());
  await settle();
}

const buttonByText = (text: string) =>
  [...host.querySelectorAll("button")].find((button) => button.textContent === text);
const select = (label: string) =>
  host.querySelector<HTMLElement>(`[role="combobox"][aria-label="${label}"]`);
const summary = (scope: "global" | "bot" = "global") =>
  host.querySelector(
    `[data-testid="local-resources-${scope}"] [data-testid="local-resources-summary"]`,
  )?.textContent;
const memoryLine = (id: "reserved" | "projected") =>
  host.querySelector(`[data-testid="local-resources-${id}"]`)?.textContent;
const noticeTexts = () =>
  [...host.querySelectorAll('[role="status"]')].map((notice) => notice.textContent);

async function choose(label: string, option: string) {
  await click(select(label));
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => entry.textContent === option,
  );
  await click(item);
}

function installDesktop(
  options: { localResources?: boolean; restart?: boolean; global?: Partial<GlobalState> } = {},
) {
  const state: GlobalState = {
    defaults: { ...(options.global?.defaults ?? base) },
    inheritedCount: options.global?.inheritedCount ?? 2,
    overriddenMemoryGb: options.global?.overriddenMemoryGb ?? 4,
    hostMemoryGb: options.global?.hostMemoryGb ?? 16,
    reservedMemoryGb: options.global?.reservedMemoryGb ?? 8,
    ...(options.global?.retainedMemoryGb === undefined
      ? {}
      : { retainedMemoryGb: options.global.retainedMemoryGb }),
  };
  window.rakazoDesktop = {
    platform: "darwin",
    computer: {
      requestAccess: async () => true,
      revokeAccess: async () => {},
      onConfigure: () => () => {},
      ...(options.localResources === false
        ? {}
        : {
            localResources: async (input: { resources?: LocalComputerResources | null } = {}) => {
              if (input.resources !== undefined) {
                state.defaults = input.resources
                  ? { ...input.resources }
                  : { ...DEFAULT_LOCAL_COMPUTER_RESOURCES };
              }
              return { ...state, defaults: { ...state.defaults } };
            },
          }),
      ...(options.restart === false ? {} : { restartLocalRuntime: async () => {} }),
    },
  } as unknown as RakazoDesktop;
  return {
    setGlobal(patch: Partial<GlobalState>) {
      Object.assign(state, patch);
    },
  };
}

function installBotServer(states: Map<string, BotState | null>) {
  installDesktop();
  const writes: BotWrite[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === "/rpc/computer/localResources") {
      const { json } = (await request.json()) as { json: { botId: string } };
      const state = states.get(json.botId);
      return Response.json({
        json: state
          ? {
              defaults: { ...state.defaults },
              override: state.override ? { ...state.override } : null,
            }
          : null,
      });
    }
    if (path === "/rpc/computer/setLocalResources") {
      const { json } = (await request.json()) as { json: BotWrite };
      writes.push(json);
      const state = states.get(json.botId);
      if (state) state.override = json.resources ? { ...json.resources } : null;
      return Response.json({ json: { ok: true } });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  return writes;
}

describe("LocalComputerResourcesSettings", () => {
  it("stays hidden without native support and omits restart when the app does not offer it", async () => {
    await render(<LocalComputerResourcesSettings key="none" />);
    expect(host.textContent).toBe("");
    installDesktop({ localResources: false });
    await render(<LocalComputerResourcesSettings key="unsupported" />);
    expect(host.textContent).toBe("");
    installDesktop({ restart: false });
    await render(<LocalComputerResourcesSettings key="supported" />);
    expect(summary()).toContain("2 GB memory");
    expect(memoryLine("reserved")).toBe("Reserved: 8 GB of 16 GB memory");
    expect(memoryLine("projected")).toBeUndefined();
    expect(buttonByText("Restart local runtime")).toBeUndefined();
  });

  it("says why the app refused to restart the runtime", async () => {
    const shown = vi.spyOn(toast, "error");
    installDesktop();
    window.rakazoDesktop!.computer!.restartLocalRuntime = async () => {
      throw new Error(
        "Error invoking remote method 'desktop.computer.restartLocalRuntime': Error: Stop your active computers before restarting the local runtime.",
      );
    };
    await render(<LocalComputerResourcesSettings />);
    await click(buttonByText("Restart local runtime"));
    expect(shown).toHaveBeenCalledWith(
      "Stop your active computers before restarting the local runtime.",
    );
    shown.mockRestore();
  });

  it("shows reserved memory and labels the after-restart projection only when it differs", async () => {
    installDesktop({
      global: {
        inheritedCount: 2,
        overriddenMemoryGb: 4,
        hostMemoryGb: 32,
        reservedMemoryGb: 8,
      },
    });
    await render(<LocalComputerResourcesSettings />);
    expect(memoryLine("reserved")).toBe("Reserved: 8 GB of 32 GB memory");
    expect(memoryLine("projected")).toBeUndefined();

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(memoryLine("projected")).toBeUndefined();
    await choose("Memory", "8 GB");
    expect(memoryLine("reserved")).toBe("Reserved: 8 GB of 32 GB memory");
    expect(memoryLine("projected")).toBe("After restart: 20 GB of 32 GB memory");
    expect(noticeTexts()).toEqual([]);

    await click(buttonByText("Save"));
    expect(host.querySelector('[data-testid="local-resources-form"]')).toBeNull();
    expect(summary()).toContain("8 GB memory");
    expect(memoryLine("reserved")).toBe("Reserved: 8 GB of 32 GB memory");
    expect(memoryLine("projected")).toBe("After restart: 20 GB of 32 GB memory");

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(select("Memory")?.textContent).toContain("8 GB");
    await choose("Memory", "4 GB");
    expect(memoryLine("projected")).toBe("After restart: 12 GB of 32 GB memory");
    await click(buttonByText("Cancel"));
    expect(host.querySelector('[data-testid="local-resources-form"]')).toBeNull();
    expect(memoryLine("projected")).toBe("After restart: 20 GB of 32 GB memory");
  });

  it("rounds the default up per inherited computer when projecting after restart", async () => {
    installDesktop({
      global: {
        defaults: {
          memoryGb: 3.5,
          cpus: 3,
          screenTimeoutSeconds: 30,
          autoRecovery: true,
        },
        inheritedCount: 2,
        overriddenMemoryGb: 4,
        hostMemoryGb: 32,
        reservedMemoryGb: 12,
      },
    });
    await render(<LocalComputerResourcesSettings />);
    expect(memoryLine("reserved")).toBe("Reserved: 12 GB of 32 GB memory");
    expect(memoryLine("projected")).toBeUndefined();

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(select("Memory")?.textContent).toContain("3.5 GB");
    expect(memoryLine("projected")).toBeUndefined();
    await choose("Memory", "4 GB");
    expect(memoryLine("projected")).toBeUndefined();
    await choose("Memory", "6 GB");
    expect(memoryLine("projected")).toBe("After restart: 16 GB of 32 GB memory");
  });

  it.each([
    [14, 2, 16],
    [32, 32, 32],
    [14, 16, 16],
    [14, 15, 16],
  ])(
    "warns once for %i GB reserved and %i GB projected on a %i GB host",
    async (reservedMemoryGb, projected, hostMemoryGb) => {
      installDesktop({
        global: {
          inheritedCount: 1,
          overriddenMemoryGb: projected - base.memoryGb,
          hostMemoryGb,
          reservedMemoryGb,
        },
      });
      await render(<LocalComputerResourcesSettings />);
      expect(memoryLine("reserved")).toBe(
        `Reserved: ${reservedMemoryGb} GB of ${hostMemoryGb} GB memory`,
      );
      expect(memoryLine("projected")).toBe(
        projected === reservedMemoryGb
          ? undefined
          : `After restart: ${projected} GB of ${hostMemoryGb} GB memory`,
      );
      expect(noticeTexts()).toEqual([expect.stringContaining("may not start")]);
    },
  );

  it("warns about an after-restart projection near capacity while current reservations are low", async () => {
    installDesktop({
      global: {
        defaults: { ...base },
        inheritedCount: 2,
        overriddenMemoryGb: 0,
        hostMemoryGb: 20,
        reservedMemoryGb: 4,
      },
    });
    await render(<LocalComputerResourcesSettings />);
    expect(memoryLine("reserved")).toBe("Reserved: 4 GB of 20 GB memory");
    expect(memoryLine("projected")).toBeUndefined();
    expect(noticeTexts()).toEqual([]);
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await choose("Memory", "8 GB");
    expect(memoryLine("projected")).toBe("After restart: 16 GB of 20 GB memory");
    expect(noticeTexts()).toEqual([expect.stringContaining("may not start")]);
  });

  it("includes retained memory in the after-restart projection and warning", async () => {
    installDesktop({
      global: {
        defaults: { ...base },
        inheritedCount: 1,
        overriddenMemoryGb: 0,
        retainedMemoryGb: 8,
        hostMemoryGb: 16,
        reservedMemoryGb: 10,
      },
    });
    await render(<LocalComputerResourcesSettings />);
    expect(memoryLine("reserved")).toBe("Reserved: 10 GB of 16 GB memory");
    expect(memoryLine("projected")).toBeUndefined();
    expect(noticeTexts()).toEqual([]);
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await choose("Memory", "8 GB");
    expect(memoryLine("projected")).toBe("After restart: 16 GB of 16 GB memory");
    expect(noticeTexts()).toEqual([expect.stringContaining("may not start")]);
  });

  it("updates reserved memory and its warning on a computer update signal without resetting a draft", async () => {
    const desktop = installDesktop({ global: { hostMemoryGb: 20 } });
    await render(<LocalComputerResourcesSettings />);
    expect(memoryLine("reserved")).toBe("Reserved: 8 GB of 20 GB memory");
    expect(noticeTexts()).toEqual([]);

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await choose("Memory", "4 GB");
    expect(select("Memory")?.textContent).toContain("4 GB");

    desktop.setGlobal({ reservedMemoryGb: 17 });
    await act(() => spaceChanged("computerUpdates", root.queryClient));
    await settle();
    expect(memoryLine("reserved")).toBe("Reserved: 17 GB of 20 GB memory");
    expect(noticeTexts()).toEqual([expect.stringContaining("may not start")]);
    expect(host.querySelector('[data-testid="local-resources-form"]')).not.toBeNull();
    expect(select("Memory")?.textContent).toContain("4 GB");
    expect(summary()).toContain("Defaults: 2 GB memory");
  });

  it("updates global defaults without resetting a draft", async () => {
    const desktop = installDesktop({ global: { hostMemoryGb: 20 } });
    await render(<LocalComputerResourcesSettings />);
    expect(summary()).toContain("Defaults: 2 GB memory");

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await choose("Screen timeout", "60 seconds");

    desktop.setGlobal({
      defaults: { ...base, memoryGb: 4, cpus: 4 },
      reservedMemoryGb: 17,
    });
    await act(() => spaceChanged("localResources", root.queryClient));
    await settle();

    expect(host.querySelector('[data-testid="local-resources-form"]')).not.toBeNull();
    expect(summary()).toContain("Defaults: 4 GB memory, 4 CPUs");
    expect(select("Memory")?.textContent).toContain("4 GB");
    expect(select("CPUs")?.textContent).toContain("4 CPUs");
    expect(select("Screen timeout")?.textContent).toContain("60 seconds");
    expect(memoryLine("reserved")).toBe("Reserved: 17 GB of 20 GB memory");
    expect(noticeTexts()).toEqual([expect.stringContaining("may not start")]);

    await click(buttonByText("Save"));
    expect(summary()).toContain("Defaults: 4 GB memory, 4 CPUs, 60s screen timeout");
  });
});

describe("BotLocalComputerResources", () => {
  it("keeps each bot's draft and saved values across a switch without saving", async () => {
    const writes = installBotServer(
      new Map<string, BotState | null>([
        ["bot-a", { defaults: { ...base }, override: null }],
        ["bot-b", { defaults: { ...base }, override: { ...custom } }],
      ]),
    );
    await render(<BotLocalComputerResources key="a" botId="bot-a" />);
    expect(summary("bot")).toBe(usingDefaults);
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await choose("Memory", "8 GB");
    expect(select("Memory")?.textContent).toContain("8 GB");

    await render(<BotLocalComputerResources key="b" botId="bot-b" />);
    expect(summary("bot")).toBe(
      "Custom: 6 GB memory, 4 CPUs, 60s screen timeout, Auto-recovery off",
    );
    expect(host.querySelector('[data-testid="local-resources-form"]')).toBeNull();
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(select("Memory")?.textContent).toContain("6 GB");
    expect(host.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");

    await render(<BotLocalComputerResources key="a-again" botId="bot-a" />);
    expect(summary("bot")).toBe(usingDefaults);
    expect(host.querySelector('[data-testid="local-resources-form"]')).toBeNull();
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(select("Memory")?.textContent).toContain("2 GB");
    expect(writes).toEqual([]);
  });

  it("saves an override equal to defaults and resets only with null", async () => {
    const state: BotState = { defaults: { ...base }, override: null };
    const writes = installBotServer(new Map([["bot-1", state]]));
    await render(<BotLocalComputerResources botId="bot-1" />);
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(buttonByText("Reset to defaults")).toBeUndefined();
    await click(buttonByText("Save"));
    expect(writes).toEqual([{ botId: "bot-1", resources: { ...base } }]);
    expect(summary("bot")).toBe(
      "Custom: 2 GB memory, 2 CPUs, 30s screen timeout, Auto-recovery on",
    );
    expect(host.textContent).not.toContain("to apply changes");

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await click(buttonByText("Reset to defaults"));
    expect(writes.at(-1)).toEqual({ botId: "bot-1", resources: null });
    expect(summary("bot")).toBe(usingDefaults);
  });

  it("keeps a selected nonpreset value when defaults change during an edit", async () => {
    const providerDefaults: LocalComputerResources = {
      memoryGb: 3.5,
      cpus: 3,
      screenTimeoutSeconds: 30,
      autoRecovery: true,
    };
    const writes = installBotServer(
      new Map([["bot-provider", { defaults: providerDefaults, override: null }]]),
    );
    await render(<BotLocalComputerResources botId="bot-provider" />);
    expect(summary("bot")).toBe(
      "Using defaults: 3.5 GB memory, 3 CPUs, 30s screen timeout, Auto-recovery on",
    );
    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(select("Memory")?.textContent).toContain("3.5 GB");
    expect(select("CPUs")?.textContent).toContain("3 CPUs");
    await choose("Memory", "4 GB");
    await choose("Memory", "3.5 GB");
    providerDefaults.memoryGb = 4;
    await act(() => spaceChanged("localResources", root.queryClient));
    await settle();
    expect(summary("bot")).toContain("4 GB memory");
    expect(select("Memory")?.textContent).toContain("3.5 GB");
    expect(select("Screen timeout")?.textContent).toContain("30 seconds");

    await choose("Screen timeout", "60 seconds");
    await click(buttonByText("Save"));
    expect(writes).toEqual([
      {
        botId: "bot-provider",
        resources: {
          memoryGb: 3.5,
          cpus: 3,
          screenTimeoutSeconds: 60,
          autoRecovery: true,
        },
      },
    ]);
    expect(summary("bot")).toBe(
      "Custom: 3.5 GB memory, 3 CPUs, 60s screen timeout, Auto-recovery on",
    );

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    expect(select("Memory")?.textContent).toContain("3.5 GB");
    expect(select("CPUs")?.textContent).toContain("3 CPUs");
    await click(host.querySelector('[data-testid="local-resources-form"] [role="switch"]'));
    await click(buttonByText("Save"));
    expect(writes.at(-1)).toEqual({
      botId: "bot-provider",
      resources: {
        memoryGb: 3.5,
        cpus: 3,
        screenTimeoutSeconds: 60,
        autoRecovery: false,
      },
    });
    expect(summary("bot")).toBe(
      "Custom: 3.5 GB memory, 3 CPUs, 60s screen timeout, Auto-recovery off",
    );
  });

  it("saves the latest inherited values for fields left untouched during a defaults change", async () => {
    const state: BotState = { defaults: { ...base }, override: null };
    const writes = installBotServer(new Map([["bot-1", state]]));
    await render(<BotLocalComputerResources botId="bot-1" />);
    expect(summary("bot")).toBe(usingDefaults);

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await choose("Screen timeout", "60 seconds");

    state.defaults = { memoryGb: 6, cpus: 4, screenTimeoutSeconds: 30, autoRecovery: false };
    await act(() => spaceChanged("localResources", root.queryClient));
    await settle();

    expect(host.querySelector('[data-testid="local-resources-form"]')).not.toBeNull();
    expect(select("Memory")?.textContent).toContain("6 GB");
    expect(select("CPUs")?.textContent).toContain("4 CPUs");
    expect(select("Screen timeout")?.textContent).toContain("60 seconds");
    expect(
      host
        .querySelector('[data-testid="local-resources-form"] [role="switch"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    await click(buttonByText("Save"));
    expect(writes).toEqual([
      {
        botId: "bot-1",
        resources: {
          memoryGb: 6,
          cpus: 4,
          screenTimeoutSeconds: 60,
          autoRecovery: false,
        },
      },
    ]);
    expect(summary("bot")).toBe(
      "Custom: 6 GB memory, 4 CPUs, 60s screen timeout, Auto-recovery off",
    );
  });
});
