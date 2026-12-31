// @vitest-environment ctrl-dom
import { usePathname } from "expo-router";
import type { ReactNode } from "react";
import { act, createElement, useContext, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { FoldRegion } from "./fold-regions";

let folds: FoldRegion[] = [];
let width = 951;
vi.mock("./fold-regions", () => ({ useFoldRegions: () => folds }));
vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
  View: ({ children }: { children?: ReactNode }) => children,
  useWindowDimensions: () => ({ width, height: 669 }),
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("react-native-gesture-handler", () => {
  const pan: object = new Proxy({}, { get: () => () => pan });
  return {
    Gesture: { Pan: () => pan },
    GestureDetector: ({ children }: { children?: ReactNode }) => children,
  };
});
vi.mock("react-native-reanimated", () => ({
  default: { View: ({ children }: { children?: ReactNode }) => children },
  useAnimatedStyle: (style: () => object) => style(),
  useSharedValue: (value: number) => ({ value }),
  withSpring: (value: number) => value,
}));
vi.mock("../api/api", () => ({ selectedSpaceId: () => "space" }));
vi.mock("../billing/access-gate", () => ({
  AppAccess: { Provider: ({ children }: { children?: ReactNode }) => children },
  useAppAccess: () => ({ state: "allowed" }),
}));
vi.mock("../native/native", () => ({ useMobileTokens: () => ({}) }));

const { setInboxHidden, useSplitView } = await import("./split-view");
const { SplitFrame } = await import("../../components/inbox/split-frame");
const { InboxBesideContext } = await import("./side-insets");

async function splitView() {
  let view: ReturnType<typeof useSplitView> | undefined;
  function Probe() {
    view = useSplitView();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  await act(async () => root.unmount());
  if (!view) throw new Error("useSplitView did not render");
  return view;
}

it("keeps a hidden chat list beside the chat while folded like a book", async () => {
  setInboxHidden(true);

  folds = [];
  const flat = await splitView();
  expect(flat).toMatchObject({ inboxHidden: true, inboxShown: false, contentWidth: 951 });

  folds = [{ x: 465, y: 0, width: 21, height: 669 }];
  const folded = await splitView();
  expect(folded).toMatchObject({ inboxHidden: true, inboxShown: true, foldActive: true });
  expect(folded.contentWidth).toBe(951 - 465 - 21);

  setInboxHidden(false);
  folds = [];
});

let mounts = 0;
function Screen() {
  const besideInbox = useContext(InboxBesideContext);
  const [draft, setDraft] = useState("");
  useEffect(() => {
    mounts += 1;
  }, []);
  const text = `${besideInbox ? "beside" : "alone"}:${draft}`;
  return createElement("button", { type: "button", onClick: () => setDraft("unsent") }, text);
}

const InboxList = () => "Chats";

it("keeps the screens mounted while the chat list comes and goes beside them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const screen = () => container.querySelector("button");
  async function show(nextWidth: number, pathname = "/thread") {
    width = nextWidth;
    vi.mocked(usePathname).mockReturnValue(pathname);
    const props = { inboxPane: InboxList, children: createElement(Screen) };
    await act(async () => root.render(createElement(SplitFrame, props)));
  }

  await show(390);
  await act(async () => screen()?.click());

  await show(844);
  expect(screen()?.textContent).toBe("beside:unsent");
  expect(container.textContent).toContain("Chats");

  await show(390);
  expect(screen()?.textContent).toBe("alone:unsent");
  expect(container.textContent).not.toContain("Chats");

  // A screen that takes the whole window has nothing beside it, however wide the window is.
  await show(844, "/computer");
  expect(screen()?.textContent).toBe("alone:unsent");
  expect(mounts).toBe(1);
  await act(async () => root.unmount());
});
