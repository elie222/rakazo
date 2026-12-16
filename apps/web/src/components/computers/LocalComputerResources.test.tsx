// @vitest-environment jsdom
import { i18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import type { LocalComputerResources, RakazoDesktop } from "@rakazo/contracts";
import { DEFAULT_LOCAL_COMPUTER_RESOURCES } from "@rakazo/contracts";
import { flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryRoot as createRoot } from "../../lib/query/query-root.test-support";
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

async function choose(label: string, option: string) {
  await click(select(label));
  const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => entry.textContent === option,
  );
  await click(item);
}

function installDesktop(options: { localResources?: boolean; restart?: boolean } = {}) {
  window.rakazoDesktop = {
    platform: "darwin",
    computer: {
      requestAccess: async () => true,
      revokeAccess: async () => {},
      onConfigure: () => () => {},
      ...(options.localResources === false
        ? {}
        : {
            localResources: async () => ({
              defaults: { ...base },
              inheritedCount: 2,
              overriddenMemoryGb: 4,
              hostMemoryGb: 16,
            }),
          }),
      ...(options.restart === false ? {} : { restartLocalRuntime: async () => {} }),
    },
  } as unknown as RakazoDesktop;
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
    expect(buttonByText("Restart local runtime")).toBeUndefined();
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
    expect(host.textContent).not.toContain("Restart to apply changes");

    await click(host.querySelector('button[aria-label="Edit local resources"]'));
    await click(buttonByText("Reset to defaults"));
    expect(writes.at(-1)).toEqual({ botId: "bot-1", resources: null });
    expect(summary("bot")).toBe(usingDefaults);
  });

  it("shows nonpreset values and keeps them when changing only timeout or recovery", async () => {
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
});
