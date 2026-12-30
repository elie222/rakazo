// @vitest-environment ctrl-dom

import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useInboxLoader } from "./use-inbox-loader";

it("ignores a reorder that finishes after its inbox unmounts", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let reload!: ReturnType<typeof useInboxLoader>;
  let reads = 0;
  function Inbox() {
    reload = useInboxLoader(async () => {
      reads++;
      return true;
    });
    return null;
  }
  try {
    act(() => root.render(createElement(StrictMode, null, createElement(Inbox))));
    await reload();
    act(() => root.unmount());
    await reload();
    expect(reads).toBe(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
