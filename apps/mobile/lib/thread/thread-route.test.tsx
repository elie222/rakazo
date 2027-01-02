// @vitest-environment ctrl-dom

import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  selected: "space-1" as string | null,
  selectSpace: vi.fn(),
  signIn: vi.fn(),
  signedIn: true,
  saved: true,
  verify: vi.fn(),
  alert: vi.fn(),
  replace: vi.fn(),
  params: {} as { spaceId?: string; botId?: string; widget?: string },
}));

const { element } = vi.hoisted(() => ({
  element:
    (tag: string) =>
    ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
      createElement(tag, onPress ? { onClick: onPress } : null, children),
}));

vi.mock("expo-router", () => ({
  useIsFocused: () => true,
  useLocalSearchParams: () => state.params,
  useRouter: () => ({ replace: state.replace }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => createElement("progress"),
  Alert: { alert: state.alert },
  Pressable: element("button"),
  Text: element("span"),
  View: element("div"),
}));
vi.mock("../../components/thread/thread-screen", () => ({
  Thread: ({ userId }: { userId: string }) => createElement("main", null, `thread:${userId}`),
}));
vi.mock("../api/api", () => ({
  currentApiBase: () => "https://app.example.test",
  selectedSpaceId: () => state.selected,
}));
vi.mock("../inbox/publish-home-bots", () => ({ selectWidgetSpace: state.selectSpace }));
vi.mock("../spaces/organizations", () => ({ selectSpaceAcrossOrganizations: state.selectSpace }));
vi.mock("../api/verified-scope", () => ({ verifiedScope: state.verify }));
vi.mock("../native/native", () => ({ useMobileTokens: () => ({}) }));
vi.mock("../auth/auth-routing", () => ({ replaceWithSignIn: state.signIn }));
vi.mock("../api/session", () => ({
  currentReadySessionGeneration: () => (state.signedIn ? 1 : 2),
  currentSessionGeneration: () => (state.signedIn ? 1 : 2),
  subscribeSessionGeneration: () => () => undefined,
  settledSessionSnapshot: async () => ({ ok: true, value: state.signedIn ? "token" : "" }),
  loadVerifiedScope: async () =>
    state.signedIn &&
    state.saved && {
      apiBase: "https://app.example.test",
      userId: "user-1",
    },
}));
vi.mock("../api/user-error", () => ({ errorText: () => "error" }));

vi.mock("../composer/incoming-share", () => ({ receiveIncomingShare: vi.fn() }));

import { redirectSystemPath } from "../../app/+native-intent";
import ThreadRoute from "../../app/thread";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.selected = "space-1";
  state.params = {};
  state.signedIn = true;
  state.saved = true;
  state.alert.mockReset();
  state.verify.mockReset();
  state.selectSpace.mockReset();
  state.replace.mockReset();
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const render = () => act(async () => root.render(createElement(ThreadRoute)));

it("sends a signed-out widget tap to sign-in before switching spaces", async () => {
  state.signedIn = false;
  state.params = { spaceId: "space-2" };
  await render();
  expect(state.signIn).toHaveBeenCalledOnce();
  expect(state.selectSpace).not.toHaveBeenCalled();
});

it("verifies the destination without requiring access to the previous space", async () => {
  state.saved = false;
  state.params = { spaceId: "space-2", botId: "planner", widget: "1" };
  state.verify.mockImplementation(async () => {
    if (state.selected !== "space-2") throw new Error("Space paused");
    return { userId: "user-1" };
  });
  state.selectSpace.mockImplementation(async (id: string) => {
    state.selected = id;
    return true;
  });
  await render();
  expect(state.alert).not.toHaveBeenCalled();
  expect(state.selected).toBe("space-2");
  expect(container.textContent).toBe("thread:user-1");
});

it("switches to the requested space before showing the thread", async () => {
  state.params = { spaceId: "space-2" };
  state.selectSpace.mockImplementation(async (spaceId: string) => {
    state.selected = spaceId;
    return true;
  });
  await render();
  expect(state.selectSpace).toHaveBeenCalledWith("space-2");
  expect(container.textContent).toBe("thread:user-1");
});

it("offers a way back when the space switch fails or is rolled back", async () => {
  state.params = { spaceId: "space-2" };
  // selectSpace reports success but a failed write rolled the selection back.
  state.selectSpace.mockResolvedValue(true);
  await render();
  expect(container.textContent).toContain("Could not switch spaces");
  expect(container.textContent).not.toContain("thread:");
  act(() => container.querySelector("button")?.click());
  expect(state.replace).toHaveBeenCalledWith("/");
});

it("shows the thread without switching when no space is requested", async () => {
  await render();
  expect(state.selectSpace).not.toHaveBeenCalled();
  expect(container.textContent).toBe("thread:user-1");
});

it("draws the next chat in its first commit once a chat confirmed the account", async () => {
  await render();
  act(() => root.unmount());
  root = createRoot(container);

  act(() => root.render(createElement(ThreadRoute)));

  expect(container.textContent).toBe("thread:user-1");
});

it("does not mount an editable chat for an archived widget pick in the selected space", async () => {
  state.params = { spaceId: "space-1", botId: "archived", widget: "1" };
  state.selectSpace.mockResolvedValue(false);
  await render();
  expect(container.querySelector("main")).toBeNull();
  expect(container.textContent).toContain("Could not open this chat");
});

it("rechecks a repeated tap on the same widget when the focused chat was archived", async () => {
  const tap = async () => {
    const path = "rakazo://thread?spaceId=space-1&botId=planner&widget=1";
    state.params = Object.fromEntries(
      new URL(redirectSystemPath({ path, initial: false })).searchParams,
    );
    await render();
  };
  state.selectSpace.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await tap();
  expect(container.querySelector("main")).not.toBeNull();
  await tap();
  expect(container.querySelector("main")).toBeNull();
  expect(container.textContent).toContain("Could not open this chat");
});
