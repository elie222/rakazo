// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoginBotGroup } from "../../components/bots/login-bot-group";
import { queryClient } from "../query/query";

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  alert: vi.fn(),
  loginBot: { botId: "bot-1", attested: false, at: null as string | null },
}));

vi.mock("../api/api", () => ({
  rpc: state.rpc,
  currentApiBase: () => "https://api.example",
  selectedSpaceId: () => "space-a",
  captureApiRequestContext: async () => ({
    apiBase: "https://api.example",
    headers: { "x-rakazo-space-id": "space-a" },
    sessionGeneration: 1,
  }),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));
vi.mock("../platform/app-foreground", () => ({ useAppForeground: () => true }));
vi.mock("../i18n/i18n", () => {
  const t = (text: string, values?: Record<string, string>) =>
    text.replace(/\{(\w+)\}/g, (_, key: string) => values?.[key] ?? key);
  return {
    t,
    useI18n: () => ({ t }),
    dateLocaleForUi: () => "en-US",
    getActiveUiLocale: () => "en",
    useUiLocale: () => "en",
  };
});
vi.mock("../api/user-error", () => ({
  errorText: (error: unknown, fallback: string) =>
    error instanceof Error && error.message ? error.message : fallback,
}));
vi.mock("react-native", () => ({ Alert: { alert: state.alert } }));
vi.mock("expo-router", () => ({
  useFocusEffect: (effect: () => undefined | (() => void)) => useEffect(effect, [effect]),
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({
    label,
    footer,
    children,
  }: {
    label?: string;
    footer?: string;
    children?: ReactNode;
  }) => createElement("section", { "aria-label": label, "data-footer": footer }, children),
  SettingsRow: ({
    title,
    detail,
    value,
    onPress,
  }: {
    title: string;
    detail?: string;
    value?: string;
    onPress?: () => void;
  }) =>
    createElement(
      "span",
      { role: "row", onClick: onPress },
      [title, detail, value].filter(Boolean).join(": "),
    ),
}));

let root: Root;
let container: HTMLDivElement;
const rows = () => [...container.querySelectorAll('[role="row"]')].map((node) => node.textContent);
type AlertButton = { text: string; style?: string; onPress?: () => void };
const alertButton = (text: string) =>
  (state.alert.mock.lastCall![2] as AlertButton[]).find((entry) => entry.text === text)!;

async function render() {
  await act(async () => root.render(createElement(LoginBotGroup, { botId: "bot-1" })));
  await act(flush);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.alert.mockReset();
  state.loginBot = { botId: "bot-1", attested: false, at: null };
  state.rpc.mockReset().mockImplementation(async (proc: string) => {
    if (proc === "credentialProviders/status")
      return { available: true, origins: ["http://gw.example.test"], connections: [] };
    if (proc === "credentialProviders/loginBot") return state.loginBot;
    throw new Error(`Unexpected RPC: ${proc}`);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  queryClient.clear();
});

describe("LoginBotGroup", () => {
  it("is hidden, and asks nothing about the bot, where no provider is available", async () => {
    state.rpc.mockImplementation(async (proc: string) => {
      if (proc === "credentialProviders/status")
        return { available: false, origins: [], connections: [] };
      throw new Error(`Unexpected RPC: ${proc}`);
    });
    await render();
    expect(container.textContent).toBe("");
    expect(state.rpc).not.toHaveBeenCalledWith("credentialProviders/loginBot", expect.anything());
  });

  it("is hidden where the server has no credential providers", async () => {
    state.rpc.mockRejectedValue(new Error("NOT_FOUND"));
    await render();
    expect(container.textContent).toBe("");
  });

  it("makes the bot a login bot only after an alert that says what it turns off", async () => {
    await render();
    await vi.waitFor(() => expect(rows()).toEqual(["Make this a login bot"]));
    expect(container.querySelector("section")?.getAttribute("data-footer")).toBe(
      "Needs its own Private computer in a Space you don't share, and no run in progress.",
    );
    await act(async () => (container.querySelector('[role="row"]') as HTMLElement).click());
    const [title, message] = state.alert.mock.lastCall!;
    expect(title).toBe("Make this a login bot");
    expect(message).toContain(
      "turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer",
    );
    expect(state.rpc).not.toHaveBeenCalledWith(
      "credentialProviders/makeLoginBot",
      expect.anything(),
    );

    state.loginBot = { botId: "bot-1", attested: true, at: "2026-11-06T10:00:00Z" };
    state.rpc.mockResolvedValueOnce(state.loginBot);
    await act(async () => alertButton("Make this a login bot").onPress!());
    await vi.waitFor(() => expect(rows()).toEqual(["Login bot: On since Nov 6"]));
    expect(state.rpc).toHaveBeenCalledWith(
      "credentialProviders/makeLoginBot",
      { botId: "bot-1" },
      expect.anything(),
    );
  });

  it("says why the bot can't be made a login bot", async () => {
    await render();
    await vi.waitFor(() => expect(rows()).toEqual(["Make this a login bot"]));
    await act(async () => (container.querySelector('[role="row"]') as HTMLElement).click());
    state.rpc.mockRejectedValueOnce(new Error("Give this bot its own Private computer first."));
    await act(async () => alertButton("Make this a login bot").onPress!());
    await vi.waitFor(() =>
      expect(state.alert).toHaveBeenLastCalledWith("Give this bot its own Private computer first."),
    );
    expect(rows()).toEqual(["Make this a login bot"]);
  });
});
