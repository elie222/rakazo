// @vitest-environment ctrl-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { uiAppearancePreference } from "../../lib/preferences/ui-appearance";
import { AppearancePicker } from "./AppearancePicker";

type SiteTool = {
  name: string;
  execute: (input: unknown) => Promise<unknown>;
};

const tools = new Map<string, SiteTool>();
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: {
      async registerTool(tool: SiteTool, { signal }: { signal: AbortSignal }) {
        tools.set(tool.name, tool);
        signal.addEventListener("abort", () => tools.delete(tool.name));
      },
    },
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(document, "modelContext");
  history.replaceState(null, "", "/");
  uiAppearancePreference.set("system");
  localStorage.clear();
});

it("registers site tools only when the appearance pilot is enabled", async () => {
  await act(async () => root.render(<AppearancePicker />));

  expect(tools.size).toBe(0);
  const light = container.querySelector<HTMLButtonElement>('[data-testid="ui-appearance-light"]');
  expect(light).not.toBeNull();
  await act(async () => light?.click());
  expect(uiAppearancePreference.get()).toBe("light");
});

it("lets an agent set Appearance and removes the tools when the picker closes", async () => {
  history.replaceState(null, "", "/?ui-sdk-pilot=1");
  await act(async () => root.render(<AppearancePicker />));
  await act(async () => vi.dynamicImportSettled());

  expect([...tools.keys()].sort()).toEqual(["act", "query", "snapshot"]);
  const snapshot = tools.get("snapshot")!;
  const actTool = tools.get("act")!;
  expect(await snapshot.execute({})).toEqual([
    expect.objectContaining({
      label: "Appearance",
      value: "system",
      actions: ["setValue"],
      items: expect.arrayContaining([
        expect.objectContaining({ label: "Light", value: "light" }),
        expect.objectContaining({ label: "Dark", value: "dark" }),
        expect.objectContaining({ label: "System", value: "system" }),
      ]),
    }),
  ]);

  let change: Promise<unknown> | undefined;
  await act(async () => {
    change = actTool.execute({
      steps: [{ ref: "Appearance", action: "setValue", args: ["Light"] }],
    });
  });
  expect(await change).toMatchObject({ ok: true });
  expect(uiAppearancePreference.get()).toBe("light");
  expect(document.documentElement.dataset.theme).toBe("light");
  expect(container.querySelector('[aria-pressed="true"]')?.textContent).toBe("Light");
  expect(await snapshot.execute({})).toEqual([expect.objectContaining({ value: "light" })]);

  for (const step of [
    { ref: "Appearance", action: "setValue", args: ["invalid"] },
    { ref: "Appearance", action: "press", args: ["Dark"] },
    { ref: "Password", action: "setValue", args: ["dark"] },
  ]) {
    expect(await actTool.execute({ steps: [step] })).toMatchObject({ ok: false });
  }
  expect(uiAppearancePreference.get()).toBe("light");

  await act(async () => uiAppearancePreference.set("dark"));
  expect(container.querySelector('[aria-pressed="true"]')?.textContent).toBe("Dark");
  expect(await snapshot.execute({})).toEqual([expect.objectContaining({ value: "dark" })]);

  await act(async () => root.render(null));
  expect(tools.size).toBe(0);
});
