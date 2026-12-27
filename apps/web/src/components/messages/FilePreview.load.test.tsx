// @vitest-environment jsdom
import { deferred } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const part = vi.hoisted(() => ({
  load: (): Promise<object> => Promise.reject(new Error("unset")),
}));
vi.mock("./FilePreview", () => part.load());

import { ArtifactFileCard } from "./ArtifactFileCard";

let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // React reports every caught render error to the console.
  vi.spyOn(console, "error").mockImplementation(() => {});
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens and closes while the preview's code loads, and keeps its failure inside the dialog", async () => {
  const code = deferred<object>();
  part.load = () => code.promise;
  await act(async () =>
    root.render(
      <ArtifactFileCard
        target={{ botId: "bot-1" }}
        artifactId="notes-1"
        name="notes.txt"
        mimeType="text/plain"
        size={5}
      />,
    ),
  );
  const open = () =>
    act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Preview notes.txt"]')!.click(),
    );
  const dialog = () => document.querySelector('[role="dialog"]');

  await open();
  expect(dialog()?.textContent).toContain("notes.txt");
  expect(dialog()?.querySelector('[aria-label="Loading preview…"]')).not.toBeNull();
  await vi.waitFor(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close preview"),
  );
  await act(async () =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    ),
  );
  expect(dialog()).toBeNull();

  await open();
  await act(async () => code.reject(new Error("Failed to fetch dynamically imported module")));
  await vi.waitFor(() => expect(dialog()?.textContent).toContain("Could not load"));
  expect(dialog()?.textContent).toContain("Refresh");
  expect(container.textContent).toContain("notes.txt");
});
