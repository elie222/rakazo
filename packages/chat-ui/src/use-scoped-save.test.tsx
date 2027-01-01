// @vitest-environment ctrl-dom
import { deferred } from "@rakazo/core/test-async";
import { act, createElement, Suspense, startTransition } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useScopedSave } from "./use-scoped-save";

it("delivers a save to the visible scope while the next screen suspends", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const request = deferred<string>();
  const onSaved = vi.fn();
  const loading = deferred<never>().promise;
  let run!: (value: string) => void;
  function Screen({ name }: { name: string }) {
    const save = useScopedSave({
      scopeNow: () => ({ key: name }),
      save: (_input: string) => request.promise,
      onSaved,
    });
    if (name === "next") throw loading;
    run = save.run;
    return name;
  }
  const show = (name: string) =>
    root.render(createElement(Suspense, { fallback: null }, createElement(Screen, { name })));
  try {
    act(() => show("current"));
    act(() => run("draft"));
    await act(async () => {
      startTransition(() => show("next"));
    });
    expect(container.textContent).toBe("current");
    await act(async () => request.resolve("saved"));
    expect(onSaved).toHaveBeenCalledWith("saved", "draft");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
