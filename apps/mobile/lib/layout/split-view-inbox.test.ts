// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { FoldRegion } from "./fold-regions";

let folds: FoldRegion[] = [];
const dimensions = { width: 951, height: 669 };
vi.mock("./fold-regions", () => ({ useFoldRegions: () => folds }));
vi.mock("react-native", () => ({
  I18nManager: { isRTL: false },
  useWindowDimensions: () => dimensions,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const { setComposerFocused, setInboxHidden, setPortraitChat, useSplitView } = await import(
  "./split-view"
);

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

it("hides the chat list while the composer is focused in portrait, not in landscape", async () => {
  folds = [];
  setInboxHidden(false);
  setComposerFocused(false);

  dimensions.width = 951;
  dimensions.height = 669;
  setComposerFocused(true);
  const landscape = await splitView();
  expect(landscape).toMatchObject({ inboxHidden: false, inboxShown: true });

  dimensions.width = 669;
  dimensions.height = 951;
  const portrait = await splitView();
  expect(portrait).toMatchObject({ inboxHidden: true, inboxShown: false, contentWidth: 669 });

  setInboxHidden(false);
  const revealed = await splitView();
  expect(revealed).toMatchObject({ inboxHidden: false, inboxShown: true });

  setComposerFocused(false);
  const blurred = await splitView();
  expect(blurred).toMatchObject({ inboxHidden: false, inboxShown: true });

  dimensions.width = 951;
  dimensions.height = 669;
});

it("hides the chat list after a bot is selected in portrait, and keeps it in landscape", async () => {
  folds = [];
  setInboxHidden(false);
  setComposerFocused(false);
  setPortraitChat(null);

  dimensions.width = 669;
  dimensions.height = 951;
  setPortraitChat("bot:helper");
  const portrait = await splitView();
  expect(portrait).toMatchObject({ inboxHidden: true, inboxShown: false, contentWidth: 669 });

  setInboxHidden(false);
  const revealed = await splitView();
  expect(revealed).toMatchObject({ inboxHidden: false, inboxShown: true });

  setPortraitChat("bot:other");
  const switched = await splitView();
  expect(switched).toMatchObject({ inboxHidden: true, inboxShown: false });

  dimensions.width = 951;
  dimensions.height = 669;
  const landscape = await splitView();
  expect(landscape).toMatchObject({ inboxHidden: false, inboxShown: true });

  setPortraitChat(null);
  setInboxHidden(false);
});
