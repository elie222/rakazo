// @vitest-environment jsdom

import { Dialog, DialogContent, DialogTitle } from "@rakazo/ui-web";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useSettingTarget } from "./use-setting-target";

// Inside the real dialog, which portals its panel a commit after it mounts.
function Panel({ loaded }: { loaded: boolean }) {
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  useSettingTarget(panel, "general", "load-web-images");
  return (
    <Dialog open>
      <DialogContent ref={setPanel} showCloseButton={false}>
        <DialogTitle>Settings</DialogTitle>
        <div data-setting="send-with-enter" />
        {loaded ? <div data-setting="load-web-images" /> : null}
      </DialogContent>
    </Dialog>
  );
}

afterEach(() => {
  document.body.innerHTML = "";
});

it("scrolls to and highlights the linked row once it loads", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const scrollIntoView = vi.fn();
  HTMLElement.prototype.scrollIntoView = scrollIntoView;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<Panel loaded={false} />));
  expect(document.querySelector("[data-highlighted]")).toBeNull();

  await act(async () => root.render(<Panel loaded />));
  const highlighted = document.querySelectorAll("[data-highlighted]");
  expect([...highlighted].map((row) => row.getAttribute("data-setting"))).toEqual([
    "load-web-images",
  ]);
  expect(scrollIntoView).toHaveBeenCalledWith({ block: "center" });
  await act(async () => root.unmount());
});
