// @vitest-environment ctrl-dom

import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SharePopover } from "./SharePopover";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("names an unnamed owner You, and starts an initial at a letter rather than an emoji", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (name: string) =>
    act(async () =>
      root.render(
        <SharePopover
          title="Plan"
          owner={{ name, image: null }}
          visibility="private"
          shareUrl={null}
          open
          onOpenChange={() => {}}
          onVisibilityChange={() => {}}
        />,
      ),
    );
  const owner = () => document.querySelector('[data-testid="page-share"]')?.textContent ?? "";
  await show("");
  expect(owner()).toContain("YYouOwner");
  await show("🦊 kit");
  expect(owner()).toContain("K🦊 kitOwner");
  await act(async () => root.unmount());
});

it("says under a choice only what its title does not", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const show = (visibility: "private" | "link") =>
    act(async () =>
      root.render(
        <SharePopover
          title="Plan"
          owner={{ name: "RJ", image: null }}
          visibility={visibility}
          shareUrl={visibility === "link" ? "https://rakazo.example/p/1" : null}
          open
          onOpenChange={() => {}}
          onVisibilityChange={() => {}}
        />,
      ),
    );
  const choices = () =>
    [...document.querySelectorAll('[role="radiogroup"] label')].map((label) => label.textContent);
  await show("private");
  expect(choices()).toEqual([
    "Only you",
    "Specific people",
    "Anyone with the linkCan view without signing in",
  ]);
  // Turning the link off warns what that does to everyone holding it.
  await show("link");
  expect(choices()).toEqual([
    "Only youThe shared link stops working",
    "Specific peopleThe shared link stops working",
    "Anyone with the linkCan view without signing in",
  ]);
  await act(async () => root.unmount());
});

it.each([true, false])(
  "discards late copy feedback after a link change (success %s)",
  async (ok) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const write = deferred<void>();
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: () => write.promise } });
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    const show = (shareUrl: string) =>
      act(async () =>
        root.render(
          <SharePopover
            title="Plan"
            owner={{ name: "Example", image: null }}
            visibility="link"
            shareUrl={shareUrl}
            open
            onOpenChange={() => {}}
            onVisibilityChange={() => {}}
          />,
        ),
      );
    await show("https://example.org/a");
    const copy = Array.from(document.querySelectorAll("button")).find(
      (button) => button.textContent === "Copy link",
    );
    await act(async () => copy!.click());
    await show("https://example.org/b");
    await act(async () => {
      if (ok) write.resolve();
      else write.reject(new Error("Unavailable"));
    });
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.body.textContent).toContain("Copy link");
    await act(async () => root.unmount());
  },
);
