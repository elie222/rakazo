// @vitest-environment jsdom

import { flush } from "@rakazo/core/test-async";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "./alert-dialog.js";

// The elements that fill the screen, the last one on top, as the browser keeps them.
let stack: Element[] = [];
let steps: string[] = [];
let clickLeft = true;
const html = document.documentElement;
const changed = () => document.dispatchEvent(new Event("fullscreenchange"));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  stack = [];
  steps = [];
  clickLeft = true;
  Object.defineProperties(document, {
    fullscreenElement: { get: () => stack.at(-1) ?? null, configurable: true },
    exitFullscreen: {
      value: async () => {
        steps.push("exit");
        await Promise.resolve();
        stack.pop();
        changed();
      },
      configurable: true,
    },
  });
  Object.defineProperty(html, "requestFullscreen", {
    value: async () => {
      steps.push("take");
      await Promise.resolve();
      if (!clickLeft) throw new TypeError("Permissions check failed");
      stack.push(html);
      changed();
    },
    configurable: true,
  });
});

afterEach(() => {
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
  Reflect.deleteProperty(html, "requestFullscreen");
  vi.unstubAllGlobals();
});

it("opens once nothing fills the screen, and is seen again after something came back", async () => {
  const page = document.body.appendChild(document.createElement("iframe"));
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = (open: boolean) =>
    root.render(
      <AlertDialog open={open}>
        <AlertDialogContent>
          <AlertDialogTitle>Run it?</AlertDialogTitle>
        </AlertDialogContent>
      </AlertDialog>,
    );
  const dialog = () => document.querySelector("[role=alertdialog]")?.textContent;

  stack = [page];
  await act(async () => render(false));
  expect(steps).toEqual([]);
  await act(async () => {
    render(true);
    await flush();
  });
  // The app takes the screen first, which leaves the page no click to come back with.
  expect(steps).toEqual(["take", "exit", "exit"]);
  expect(dialog()).toContain("Run it?");

  // Without a click to spend the app is refused the screen, and still leaves.
  clickLeft = false;
  await act(async () => {
    stack = [page];
    changed();
    await flush();
  });
  expect(stack).toEqual([]);
  expect(dialog()).toContain("Run it?");
  await act(async () => root.unmount());
});
