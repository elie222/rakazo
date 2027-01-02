// @vitest-environment ctrl-dom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { RoutineDraftState } from "../../../lib/routines/routine-draft";
import { emptyRoutineDraftState, emptyWatchDraft } from "../../../lib/routines/routine-draft";
import { RoutineModelSettings } from "./model-settings";

const credentials = vi.hoisted(() => vi.fn().mockResolvedValue([]));
vi.mock("../../../lib/query/rpc", () => {
  const rpc = {
    me: async () => null,
    spacePolicy: { get: async () => null },
    models: { credentials, list: async () => [] },
  };
  return { rpc, rpcForSpace: () => rpc, createSpaceRpc: () => rpc, selectedSpaceId: () => null };
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function open(draft: RoutineDraftState, onChange = vi.fn(), computerOffered = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <RoutineModelSettings
          draft={draft}
          onChange={onChange}
          fieldId="routine"
          computerOffered={computerOffered}
        />
      </QueryClientProvider>,
    ),
  );
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="Advanced"]')!;
  await act(async () => trigger.click());
  return { root, onChange, trigger };
}

const inChatSwitch = () => document.getElementById("routine-in-chat") as HTMLButtonElement | null;

it("turns on running in the chat from the advanced settings", async () => {
  const draft = emptyRoutineDraftState();
  const { root, onChange } = await open(draft);

  expect(inChatSwitch()?.closest('[data-slot="field"]')?.textContent).toContain("Run in the chat");
  await act(async () => inChatSwitch()!.click());
  expect(onChange).toHaveBeenCalledWith({ ...draft, inChat: true });
  await act(async () => root.unmount());
});

it("marks the advanced button only when the routine runs in the chat", async () => {
  const quiet = await open(emptyRoutineDraftState());
  expect(quiet.trigger.querySelector("span[aria-hidden]")).toBeNull();
  await act(async () => quiet.root.unmount());
  document.body.replaceChildren();
  const { root, trigger } = await open({ ...emptyRoutineDraftState(), inChat: true });

  expect(trigger.querySelector("span[aria-hidden]")).not.toBeNull();
  await act(async () => root.unmount());
});

it("offers no in-chat switch to a routine that watches for changes", async () => {
  const { root } = await open({
    ...emptyRoutineDraftState(),
    inChat: true,
    watch: emptyWatchDraft(),
  });

  expect(inChatSwitch()).toBeNull();
  await act(async () => root.unmount());
});

const computerSwitch = () =>
  document.getElementById("routine-computer") as HTMLButtonElement | null;

it("offers Use my computer whenever the server offers it, including in-chat and webhook routines", async () => {
  const hidden = await open(emptyRoutineDraftState());
  expect(computerSwitch()).toBeNull();
  await act(async () => hidden.root.unmount());
  document.body.replaceChildren();

  const draft = emptyRoutineDraftState();
  const { root, onChange } = await open(draft, vi.fn(), true);
  expect(computerSwitch()?.closest('[data-slot="field"]')?.textContent).toContain(
    "Use my computer",
  );
  await act(async () => computerSwitch()!.click());
  expect(onChange).toHaveBeenCalledWith({ ...draft, useComputer: true });
  await act(async () => root.unmount());
  document.body.replaceChildren();

  const inChat = await open({ ...draft, inChat: true }, vi.fn(), true);
  expect(computerSwitch()).not.toBeNull();
  await act(async () => inChat.root.unmount());
  document.body.replaceChildren();

  const hooked = await open({ ...draft, webhookEnabled: true }, vi.fn(), true);
  expect(computerSwitch()).not.toBeNull();
  await act(async () => hooked.root.unmount());
});

it("keeps Use my computer on when the routine starts running in the chat", async () => {
  const draft = { ...emptyRoutineDraftState(), useComputer: true };
  const { root, onChange } = await open(draft, vi.fn(), true);
  await act(async () => inChatSwitch()!.click());
  expect(onChange).toHaveBeenCalledWith({ ...draft, inChat: true });
  await act(async () => root.unmount());
});

it("uses the serving server's thinking default when the Space displays a different server", async () => {
  credentials.mockResolvedValueOnce(
    ["East", "West"].map((id, preferenceRank) => ({
      id,
      preferenceRank,
      label: id,
      provider: "openai-compatible",
      hasKey: true,
      isDefault: false,
      modelId: preferenceRank ? "shared" : "other",
      preferenceModelId: "other",
      enabledModelIds: ["other", "shared"],
      modelSettings: {
        shared: { reasoning: !preferenceRank, thinkingLevel: preferenceRank ? "off" : "high" },
      },
    })),
  );
  const { root } = await open({
    ...emptyRoutineDraftState(),
    modelKey: "openai-compatible::shared",
  });
  // The picker appears once the connection queries settle.
  await act(async () =>
    vi.waitFor(() =>
      expect(document.getElementById("routine-thinking")?.textContent ?? "").toContain(
        "Default (High)",
      ),
    ),
  );
  await act(async () => root.unmount());
});
