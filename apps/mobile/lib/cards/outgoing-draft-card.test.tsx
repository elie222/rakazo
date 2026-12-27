// @vitest-environment jsdom

import type { MessageBlock } from "@rakazo/contracts";
import { router } from "expo-router";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children }: { children?: ReactNode }) =>
      createElement(tag, null, children),
}));
vi.mock("react-native", () => ({
  Pressable: element("button"),
  StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
  Text: element("span"),
  TextInput: () => null,
  View: element("div"),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    actions,
    onPressAction,
  }: {
    actions: { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
  }) =>
    actions.map(({ id, title }) =>
      createElement(
        "button",
        {
          key: id,
          type: "button",
          "data-menu": id,
          onClick: () => onPressAction({ nativeEvent: { event: id } }),
        },
        title,
      ),
    ),
}));
vi.mock("../api/api", () => ({ selectedSpaceId: () => "space-1" }));
vi.mock("../api/user-error", () => ({ errorText: (_: unknown, fallback: string) => fallback }));
vi.mock("../native/native", () => ({
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../platform/open-url", () => ({ openExternalUrl: vi.fn() }));
vi.mock("../query/query", () => ({
  queryClient: {},
  rpcQuery: () => ({}),
  useSave: () => ({ pending: false, error: null, input: undefined, run: vi.fn() }),
}));
vi.mock("../thread/thread-read-only", () => ({ useThreadReadOnly: () => false }));
vi.mock("../../components/native/native-action-button", () => ({ NativeActionButton: () => null }));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../../components/cards/ThreadCard", () => ({
  ThreadCard: element("div"),
  ThreadCardActions: element("div"),
}));

import { OutgoingDraftCard } from "../../components/cards/OutgoingDraftCard";

it("opens the bot's rules from a card its own rule asked for, and changes no other card", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const menuOf = async (card: Partial<Extract<MessageBlock, { kind: "ask" }>>) => {
    await act(async () =>
      root.render(
        <OutgoingDraftCard
          block={{
            kind: "ask",
            text: "Email",
            status: "pending",
            approvalEffectId: "effect-1",
            outgoingDraft: {
              source: "Email",
              keys: { to: "to", subject: "subject", body: "text" },
              values: { kind: "email", to: "sam@example.test", subject: "Handoff", body: "Hi" },
            },
            ...card,
          }}
          bot={{ id: "bot-1", name: "Milo" }}
          messageId="message-1"
          runId="run-1"
          target={{ threadId: "thread-1" } as never}
          canAnswer
        />,
      ),
    );
    return [...container.querySelectorAll<HTMLElement>("[data-menu]")];
  };
  const send = { id: "allow", label: "Send" };
  const always = { id: "always", label: "Allow recipients for this bot" };
  expect(await menuOf({ actions: [send] })).toEqual([]);
  const plain = await menuOf({ actions: [send, always] });
  expect(plain.map((item) => item.textContent)).toEqual(["Allow recipients for this bot"]);
  const asked = await menuOf({ actions: [send], botRule: true });
  expect(asked.map((item) => item.textContent)).toEqual(["Approval settings…"]);
  await act(async () => asked[0]!.click());
  expect(vi.mocked(router.push)).toHaveBeenCalledWith({
    pathname: "/approvals",
    params: { spaceId: "space-1", botId: "bot-1", name: "Milo" },
  });
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
