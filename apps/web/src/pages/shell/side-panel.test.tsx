// @vitest-environment jsdom

import type { Bot, ThreadSnapshot } from "@rakazo/contracts";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { createSpaceRpc } from "../../lib/query/rpc";
import type { RoutineList } from "../routines/RoutineList";

vi.mock("@lingui/react/macro", () => {
  const t = (parts: TemplateStringsArray, ...values: unknown[]) =>
    parts.reduce((text, part, index) => `${text}${index > 0 ? values[index - 1] : ""}${part}`, "");
  return { useLingui: () => ({ t }), Trans: ({ children }: { children: ReactNode }) => children };
});
vi.mock("@rakazo/ui-web", () => ({
  Button: (props: ComponentProps<"button">) => <button type="button" {...props} />,
}));
vi.mock("./resizable-side-panel", () => ({
  ResizableSidePanel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/pages/PagesList", () => ({ PagesList: () => null }));
vi.mock("../routines/RoutineEditor", () => ({ RoutineEditor: () => null }));
vi.mock("../space/GroupPanel", () => ({
  CreateGroupForm: () => null,
  GroupSettings: () => null,
}));
// Only the panel's save contract matters here: settings travels as a patch whose
// computerMode is present only when the user changed it.
vi.mock("./bots/bot-panel", () => ({
  BotSettings: ({
    bot,
    onSave,
  }: {
    bot: { computerMode: string };
    onSave: (patch: Record<string, unknown>) => Promise<void>;
  }) => (
    <>
      <button
        type="button"
        aria-label="Save computer mode"
        data-roster-mode={bot.computerMode}
        onClick={() => onSave({ computerMode: "team" })}
      />
      <button type="button" aria-label="Save profile" onClick={() => onSave({ name: "New" })} />
    </>
  ),
}));

import { ShellSidePanel } from "./side-panel";

const base = {
  id: "bot-1",
  spaceId: "space-1",
  name: "Ada",
  title: "Helper",
  description: "Helps",
  instructions: "Helps",
  color: "ink",
  notifyOnFinish: true,
  pinned: false,
  sectionId: null,
  archivedAt: null,
  unread: false,
  parentBotId: null,
  memoryScope: null,
  threadId: "thread-1",
  preview: "",
  status: "idle",
  runErrorId: null,
  computerMode: "team",
  updatedAt: "2026-09-01T00:00:00.000Z",
  createdAt: "2026-09-01T00:00:00.000Z",
  voiceId: null,
  autoSpeak: false,
  modelProvider: null,
  modelId: null,
  thinkingLevel: null,
  teamChatAmbientEnabled: false,
  teamChatRules: "",
  fleetManagement: true,
  replyMode: "chat",
  disabledBuiltinTools: [],
  webhookConfigured: false,
  spawnKey: null,
} as Bot;

function bot(overrides: Partial<Bot> = {}): Bot {
  return { ...base, ...overrides } as Bot;
}

let container: HTMLDivElement;
let root: Root;

/** The rpc the shell would hand the panel, with only the bots calls the save makes. */
function panelRpc(rpcBot: Bot) {
  const setComputer = vi.fn(async (_input: { botId: string; mode: string }) => rpcBot);
  const update = vi.fn(async (_input: Record<string, unknown>) => rpcBot);
  return {
    setComputer,
    update,
    rpc: { bots: { setComputer, update } } as unknown as ReturnType<typeof createSpaceRpc>,
  };
}

async function renderPanel(rpc: ReturnType<typeof createSpaceRpc>, active: Bot) {
  await act(async () => {
    root.render(
      <ShellSidePanel
        rpc={rpc}
        panel="settings"
        setPanel={() => undefined}
        active={active}
        activeGroup={undefined}
        bots={[active]}
        groups={[]}
        setBots={() => undefined}
        setGroups={() => undefined}
        navigate={() => undefined}
        refreshBots={async () => undefined}
        refreshGroupThread={async (): Promise<ThreadSnapshot> => ({}) as ThreadSnapshot}
        computerOpen={false}
        computerPanel={null}
        routineList={{} as Omit<ComponentProps<typeof RoutineList>, "preview">}
        routineEditorProps={null}
        openBot={() => undefined}
        modelFocusRequest={0}
        onClearBot={() => undefined}
        discardChatAttachments={() => undefined}
        onCoversChat={() => undefined}
        onOverlays={() => undefined}
      />,
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("ShellSidePanel bot saves", () => {
  it("sends an explicit computer switch even when the roster copy already shows it", async () => {
    // The roster copy cannot be trusted for this compare: it can predate the
    // change, and the panel sends computerMode only for a user change.
    const { rpc, setComputer, update } = panelRpc(bot());
    await renderPanel(rpc, bot());
    expect(
      document.querySelector('[aria-label="Save computer mode"]')?.getAttribute("data-roster-mode"),
    ).toBe("team");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Save computer mode"]')!.click(),
    );
    expect(setComputer).toHaveBeenCalledWith({ botId: "bot-1", mode: "team" });
    expect(update.mock.calls[0]?.[0]).not.toHaveProperty("computerMode");
  });

  it("keeps the computer switch off a save that does not change the computer", async () => {
    const { rpc, setComputer, update } = panelRpc(bot());
    await renderPanel(rpc, bot());
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Save profile"]')!.click(),
    );
    expect(setComputer).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({ botId: "bot-1", name: "New" });
  });
});
