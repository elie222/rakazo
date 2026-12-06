// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const credentialProviders = vi.hoisted(() => ({
  status: vi.fn(),
  loginBot: vi.fn(),
  makeLoginBot: vi.fn(),
}));

vi.mock("../../lib/query/rpc", () => {
  const client = { credentialProviders, bots: { list: vi.fn() } };
  return {
    rpc: client,
    rpcForSpace: () => client,
    createSpaceRpc: () => client,
    selectedSpaceId: () => null,
  };
});
vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return {
    useLingui: () => ({ t, i18n: { locale: "en" } }),
    Trans: ({ children }: { children: ReactNode }) => children,
  };
});

import { setLabs } from "../../lib/bootstrap";
import { LoginBotSettings } from "./LoginBotSettings";

let container: HTMLDivElement;
let root: Root;
let queryClient: QueryClient;

const settle = () => act(flush);

async function render() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <LoginBotSettings botId="bot-1" />
      </QueryClientProvider>,
    );
  });
  // The bot is read once the provider list says the feature is here.
  await settle();
  await settle();
}

const find = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
/** The dialog's own Make this a login bot, not the row's button behind it. */
const confirmButton = () =>
  [...document.querySelectorAll('[role="alertdialog"] button')].find(
    (item) => item.textContent === "Make this a login bot",
  ) as HTMLElement;

async function click(target: HTMLElement | null) {
  if (!target) throw new Error("Missing element");
  await act(async () => target.click());
  await settle();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  credentialProviders.status
    .mockReset()
    .mockResolvedValue({ available: true, origins: ["http://gw.example.test"], connections: [] });
  credentialProviders.loginBot
    .mockReset()
    .mockResolvedValue({ botId: "bot-1", attested: false, at: null });
  credentialProviders.makeLoginBot.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  setLabs([]);
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.unstubAllGlobals();
});

describe("LoginBotSettings", () => {
  it("is hidden, and asks nothing about the bot, where no provider is available", async () => {
    credentialProviders.status.mockResolvedValue({
      available: false,
      origins: [],
      connections: [],
    });
    await render();
    expect(find("login-bot")).toBeNull();
    expect(credentialProviders.loginBot).not.toHaveBeenCalled();
  });

  it("is offered where Texted codes are on in Labs, with no provider", async () => {
    credentialProviders.status.mockResolvedValue({
      available: false,
      origins: [],
      connections: [],
    });
    setLabs(["texted_codes"]);
    await render();
    await click(find("login-bot-make"));
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Texted codes are then typed for it.",
    );
  });

  it("makes the bot a login bot only after a confirmation that says what it turns off", async () => {
    credentialProviders.makeLoginBot.mockResolvedValueOnce({
      botId: "bot-1",
      attested: true,
      at: "2026-11-06T10:00:00.000Z",
    });
    await render();
    expect(credentialProviders.loginBot).toHaveBeenCalledWith({ botId: "bot-1" });
    expect(find("login-bot-state")).toBeNull();
    expect(find("login-bot")?.textContent).toContain(
      "Needs its own Private computer in a Space you don't share, and no run in progress.",
    );
    await click(find("login-bot-make"));
    const text = document.body.textContent ?? "";
    expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Make this a login bot",
    );
    expect(text).toContain(
      "turns off its shell, file-writing, desktop and image tools, and deletes the files on its computer",
    );
    expect(credentialProviders.makeLoginBot).not.toHaveBeenCalled();
    await click(confirmButton());
    expect(credentialProviders.makeLoginBot).toHaveBeenCalledWith({ botId: "bot-1" });
    expect(find("login-bot-state")?.textContent).toBe("On since Nov 6");
    expect(find("login-bot-make")).toBeNull();
  });

  it("reads the bot list again, so its tool switches show the tools it turned off", async () => {
    credentialProviders.makeLoginBot.mockResolvedValueOnce({
      botId: "bot-1",
      attested: true,
      at: "2026-11-06T10:00:00.000Z",
    });
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await render();
    await click(find("login-bot-make"));
    await click(confirmButton());
    const paths = invalidate.mock.calls.map(
      ([filters]) => (filters?.queryKey?.[0] ?? []) as unknown[],
    );
    expect(paths.some((path) => path.slice(-2).join("/") === "bots/list")).toBe(true);
  });

  it("keeps the confirmation open with the reason when the bot can't be made one", async () => {
    credentialProviders.makeLoginBot.mockRejectedValueOnce(
      new Error("Give this bot its own Private computer first."),
    );
    await render();
    await click(find("login-bot-make"));
    await click(confirmButton());
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Give this bot its own Private computer first.",
    );
    expect(find("login-bot-state")).toBeNull();
  });
});
