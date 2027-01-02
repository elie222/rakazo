// @vitest-environment ctrl-dom

import type { PageVisibility } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

type Button = { text: string; onPress?: (value?: string) => void };
type Summary = {
  id: string;
  title: string;
  pinned: boolean;
  visibility: PageVisibility;
  currentVersion?: number;
  updatedAt: string;
};

const host = vi.hoisted(() => ({
  server: [] as Summary[],
  renameFails: false,
  /** The server makes the change, then the connection drops before its answer arrives. */
  loseAnswer: false,
  listFails: false,
  alert: null as Button[] | null,
  focus: null as (() => void) | null,
  menus: new Map<string, { actions: { id: string }[]; press: (id: string) => void }>(),
  prompt: null as Button[] | null,
  pushed: [] as unknown[],
  sheet: null as Button[] | null,
}));

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: {
    alert: (_title: string, _message: string, buttons: Button[]) => {
      host.alert = buttons;
    },
    prompt: (_title: string, _message: unknown, buttons: Button[]) => {
      host.prompt = buttons;
    },
  },
  Modal: () => null,
  Platform: { OS: "ios" },
  Pressable: () => null,
  ScrollView: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
  StyleSheet: { create: (styles: unknown) => styles },
  Text: ({ children }: { children?: ReactNode }) => createElement("p", {}, children),
  TextInput: () => null,
  useWindowDimensions: () => ({ fontScale: 1, width: 390, height: 844 }),
  View: ({ children }: { children?: ReactNode }) => createElement("div", {}, children),
}));
vi.mock("@expo/ui/community/menu", () => ({
  MenuView: ({
    title,
    actions,
    onPressAction,
    children,
  }: {
    title: string;
    actions: { id: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => {
    host.menus.set(title, {
      actions,
      press: (id) => onPressAction({ nativeEvent: { event: id } }),
    });
    return createElement("div", {}, children);
  },
}));
vi.mock("../messages/message-action-sheet", () => ({
  presentMessageActionSheet: ({ actions }: { actions: Button[] }) => {
    host.sheet = actions;
  },
}));
vi.mock("../layout/side-insets", () => ({ useSideInsets: () => ({}) }));
vi.mock("@rakazo/chat-ui/native", () => ({ PageIcon: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-router", () => ({
  useLocalSearchParams: () => ({ botId: "b1" }),
  useRouter: () => ({ push: (href: unknown) => host.pushed.push(href) }),
  // On screen once mounted, and again each time a sheet over it is dismissed.
  useFocusEffect: (effect: () => void) => {
    host.focus = effect;
    useEffect(effect, [effect]);
  },
}));
vi.mock("../../components/settings/settings-group", () => ({
  SettingsGroup: ({ children }: { children?: ReactNode }) => createElement("section", {}, children),
  SettingsRow: ({ title, detail }: { title: string; detail?: string }) =>
    createElement("p", {}, `${title} | ${detail ?? ""}`),
}));
vi.mock("../../components/native/native-action-button", () => ({
  NativeActionButton: ({ label, onPress }: { label: string; onPress: () => void }) =>
    createElement("button", { type: "button", onClick: onPress }, label),
}));
vi.mock("../../components/native/native-symbol", () => ({ NativeSymbol: () => null }));
vi.mock("../inbox/activity", () => ({ formatActivityRelativeTime: () => "now" }));
vi.mock("../native/native", () => ({
  native: {},
  useMobileTokens: () => ({}),
  useResolvedAppearance: () => "light",
}));
vi.mock("../api/session", () => ({ registerSessionDiskCache: () => undefined }));
vi.mock("./page-runtime", () => ({ loadPageRuntime: async () => "" }));
vi.mock("../api/api", () => ({
  rpc: vi.fn(async (proc: string, input: Record<string, string>) => {
    const page = host.server.find((each) => each.id === input.pageId);
    if (proc === "pages/list") {
      if (host.listFails) throw new Error("Invalid page list cursor");
      return { items: host.server.map((each) => ({ ...each })), nextCursor: null };
    }
    if (proc === "pages/pin" || proc === "pages/remove") {
      if (proc === "pages/pin") page!.pinned = input.pinned as unknown as boolean;
      else host.server = host.server.filter((each) => each !== page);
      if (host.loseAnswer) throw new TypeError("Network request failed");
      return proc === "pages/pin" ? { ...page } : { ok: true };
    }
    if (proc === "pages/setVisibility") {
      page!.visibility = input.visibility as Summary["visibility"];
      return { visibility: page!.visibility, shareUrl: null };
    }
    if (proc === "pages/rename") {
      if (host.renameFails) throw new Error("offline");
      page!.title = input.title!;
      if (host.loseAnswer) throw new TypeError("Network request failed");
      return { ...page };
    }
    if (proc === "pages/versions") return [{ id: "v-1", version: 1, savedAt: "2026-01-01" }];
    if (proc === "pages/restoreVersion") return { ok: true };
    throw new Error(`unexpected ${proc}`);
  }),
}));

const { default: PagesScreen } = await import("../../app/pages");
const { rpc } = await import("../api/api");

const rows = (container: HTMLElement) =>
  [...container.querySelectorAll("p")].map((row) => row.textContent);
const actions = (title: string) => host.menus.get(title)?.actions.map((action) => action.id);

async function library() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host.server = [
    { id: "p1", title: "Plan", pinned: false, visibility: "private", updatedAt: "2026-01-01" },
  ];
  host.menus.clear();
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(createElement(PagesScreen)));
  return { container, root };
}

it("shows a share change made in the sheet once the sheet is dismissed", async () => {
  const { container, root } = await library();
  expect(rows(container)).toEqual(["Plan | now"]);
  expect(actions("Plan")).not.toContain("copy");

  // Share opens the sheet over the list; anyone with the link can view once it is dismissed.
  await act(async () => host.menus.get("Plan")!.press("share"));
  expect(host.pushed.at(-1)).toEqual({ pathname: "/page-share", params: { pageId: "p1" } });
  await rpc("pages/setVisibility", { pageId: "p1", visibility: "link" });
  await act(async () => host.focus?.());
  expect(rows(container)).toEqual(["Plan | Shared · now"]);
  expect(actions("Plan")).toContain("copy");

  await rpc("pages/setVisibility", { pageId: "p1", visibility: "people" });
  await act(async () => host.focus?.());
  expect(rows(container)).toEqual(["Plan | Specific people · now"]);
  expect(actions("Plan")).not.toContain("copy");

  // And private again.
  await rpc("pages/setVisibility", { pageId: "p1", visibility: "private" });
  await act(async () => host.focus?.());
  expect(rows(container)).toEqual(["Plan | now"]);
  expect(actions("Plan")).not.toContain("copy");
  await act(async () => root.unmount());
});

it("renames a page from its menu, keeping it as it was on cancel, an empty name or a failure", async () => {
  const { container, root } = await library();
  const renames = () => vi.mocked(rpc).mock.calls.filter(([proc]) => proc === "pages/rename");
  const rename = async (button: "Cancel" | "Save", value?: string) => {
    host.prompt = null;
    await act(async () => host.menus.get(rows(container)[0]!.split(" | ")[0]!)!.press("rename"));
    await act(async () => host.prompt!.find((each) => each.text === button)!.onPress?.(value));
  };
  vi.mocked(rpc).mockClear();

  await rename("Cancel");
  await rename("Save", "   ");
  await rename("Save", "Plan");
  // Longer than a page title may be: the prompt keeps it rather than saving.
  await rename("Save", "x".repeat(201));
  expect(renames()).toEqual([]);
  expect(rows(container)).toEqual(["Plan | now"]);

  await rename("Save", "  Launch plan ");
  expect(renames()).toEqual([["pages/rename", { pageId: "p1", title: "Launch plan" }]]);
  expect(rows(container)).toEqual(["Launch plan | now"]);

  host.renameFails = true;
  await rename("Save", "Other");
  expect(rows(container)).toEqual(["Could not rename the page.", "Launch plan | now"]);
  host.renameFails = false;
  await act(async () => root.unmount());
});

it("shows what the server has after a rename, pin or delete whose answer was lost", async () => {
  const { container, root } = await library();
  host.loseAnswer = true;
  host.prompt = null;
  await act(async () => host.menus.get("Plan")!.press("rename"));
  await act(async () => host.prompt!.find((each) => each.text === "Save")!.onPress?.("Launch"));
  expect(rows(container)).toEqual(["Could not rename the page.", "Launch | now"]);

  await act(async () => host.menus.get("Launch")!.press("pin"));
  expect(rows(container)).toEqual(["Could not pin the page.", "Launch | now"]);
  // Pinned on the server, so its menu now offers Unpin.
  const pin = host.menus.get("Launch")!.actions.find((action) => action.id === "pin");
  expect(pin).toMatchObject({ title: "Unpin from chat list" });

  await act(async () => host.menus.get("Launch")!.press("delete"));
  await act(async () => host.alert!.find((each) => each.text === "Delete")!.onPress?.());
  expect(rows(container)).toEqual(["Pages this bot builds for you appear here."]);
  host.loseAnswer = false;
  await act(async () => root.unmount());
});

it("says a list that could not load in the user's words, and Try again reads it again", async () => {
  host.listFails = true;
  const { container, root } = await library();
  expect(container.textContent).toBe("Could not load pages.Try again");
  host.listFails = false;
  await act(async () => container.querySelector("button")!.click());
  expect(rows(container)).toEqual(["Plan | now"]);
  await act(async () => root.unmount());
});

it("restores the picked version once confirmed, offered only when there is one", async () => {
  const { root } = await library();
  expect(actions("Plan")).not.toContain("restore");
  host.server[0]!.currentVersion = 2;
  await act(async () => host.focus?.());
  await act(async () => host.menus.get("Plan")!.press("restore"));
  await act(async () => host.sheet!.find((each) => each.text === "v1 (now)")!.onPress?.());
  expect(rpc).not.toHaveBeenCalledWith("pages/restoreVersion", expect.anything());
  await act(async () => host.alert!.find((each) => each.text === "View")!.onPress?.());
  expect(host.pushed.at(-1)).toEqual({
    pathname: "/page-review",
    params: { pageId: "p1", version: 1 },
  });
  await act(async () => host.alert!.find((each) => each.text === "Restore")!.onPress?.());
  expect(rpc).toHaveBeenCalledWith("pages/restoreVersion", { pageId: "p1", versionId: "v-1" });
  await act(async () => root.unmount());
});
