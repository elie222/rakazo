import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { captureScreenshot } from "../helpers/helpers";

const computerRoot = path.resolve(import.meta.dirname, "../../../../infra/sandboxes/computer");

async function openComputerEmbed(
  page: Page,
  options: {
    touch?: boolean;
    viewOnly?: boolean;
    viewport?: { width: number; height: number };
    /** What stays visible above the phone keyboard. */
    visible?: { height: number; top: number };
  } = {},
) {
  const touch = options.touch ?? true;
  const assets = new Map([
    ["/embed.html", await readFile(path.join(computerRoot, "embed.html"), "utf8")],
    [
      "/clipboard-bridge.js",
      await readFile(path.join(computerRoot, "clipboard-bridge.js"), "utf8"),
    ],
    ["/mobile-keyboard.js", await readFile(path.join(computerRoot, "mobile-keyboard.js"), "utf8")],
    ["/remote-view.js", await readFile(path.join(computerRoot, "remote-view.js"), "utf8")],
    [
      "/remote-connection.js",
      await readFile(path.join(computerRoot, "remote-connection.js"), "utf8"),
    ],
    ["/remote-gestures.js", await readFile(path.join(computerRoot, "remote-gestures.js"), "utf8")],
    [
      "/remote-gesture-settings.js",
      await readFile(path.join(computerRoot, "remote-gesture-settings.js"), "utf8"),
    ],
    ["/remote-trackpad.js", await readFile(path.join(computerRoot, "remote-trackpad.js"), "utf8")],
    ["/remote-keys.js", await readFile(path.join(computerRoot, "remote-keys.js"), "utf8")],
    ["/remote-dock.js", await readFile(path.join(computerRoot, "remote-dock.js"), "utf8")],
    [
      "/core/rfb.js",
      `export default class RFB extends EventTarget {
        constructor() {
          super();
          this.viewOnly = false;
          this.focusOnClick = true;
          globalThis.__rfb = this;
          globalThis.__rfbKeys = [];
          globalThis.__rfbClipboard = [];
        }
        sendKey(...args) { globalThis.__rfbKeys.push(args); }
        clipboardPasteFrom(text) { globalThis.__rfbClipboard.push(text); }
      }`,
    ],
    [
      "/core/input/keyboard.js",
      `export default class Keyboard {
        constructor() { this.onkeyevent = null; }
        grab() {}
        ungrab() {}
      }`,
    ],
    ["/core/input/keysym.js", "export default { XK_BackSpace: 0xff08 };"],
    ["/core/input/keysymdef.js", "export default { lookup: (codePoint) => codePoint };"],
  ]);

  await page.addInitScript(
    ({ touch: isTouch, visible }) => {
      Object.defineProperty(navigator, "maxTouchPoints", {
        configurable: true,
        value: isTouch ? 1 : 0,
      });
      const viewport = new EventTarget();
      Object.defineProperties(viewport, {
        height: { configurable: true, value: visible.height },
        offsetTop: { configurable: true, value: visible.top },
      });
      Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    },
    {
      touch,
      visible: options.visible ?? { height: 420, top: 12 },
    },
  );
  await page.setViewportSize(options.viewport ?? { width: 390, height: 844 });
  await page.route("http://keyboard.test/**", async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    const body = assets.get(pathname);
    if (body == null) return route.fulfill({ status: 404, body: "Not found" });
    return route.fulfill({
      contentType: pathname.endsWith(".html") ? "text/html" : "text/javascript",
      body,
    });
  });
  await page.goto(`http://keyboard.test/embed.html${options.viewOnly ? "?view_only=true" : ""}`);
}

test("touch users can open and dismiss the remote computer keyboard", async ({
  page,
}, testInfo) => {
  await openComputerEmbed(page);
  const keyboardButton = page.getByRole("button", { name: "Show keyboard" });
  // The trackpad starts on, so its toggle offers direct touch.
  const trackpadButton = page.getByRole("button", { name: "Use direct touch" });
  const keyboardInput = page.getByRole("textbox", { name: "Remote computer keyboard input" });
  const keyboardField = page.locator("#mobile-keyboard-input");
  await expect(keyboardButton).toBeVisible();
  await expect(trackpadButton).toBeVisible();
  await expect(page.getByRole("button", { name: "Escape" })).toHaveCount(0);
  await page.getByRole("button", { name: "Keys", exact: true }).click();
  await expect(page.getByRole("button", { name: "Escape" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Ctrl", exact: true })).toBeVisible();
  await expect(keyboardInput).toHaveCount(0);

  await expect(page.getByRole("button", { name: "Zoom in" })).toBeEnabled();
  await trackpadButton.click();
  await expect(page.getByRole("button", { name: "Use trackpad" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Zoom in" })).toBeDisabled();
  await page.getByRole("button", { name: "Use trackpad" }).click();
  await expect(trackpadButton).toBeVisible();
  await expect(page.getByRole("button", { name: "Zoom in" })).toBeEnabled();

  await keyboardButton.click();
  await expect(page.getByRole("button", { name: "Hide keyboard" })).toBeVisible();
  await expect(keyboardInput).toBeFocused();
  await expect(page.locator("html")).toHaveClass(/mobile-keyboard-open/);
  await expect(page.locator("#screen")).toHaveCSS("height", "420px");
  await expect
    .poll(() =>
      page.evaluate(() => ({
        height: document.documentElement.style.getPropertyValue("--mobile-visual-height"),
        top: document.documentElement.style.getPropertyValue("--mobile-visual-top"),
      })),
    )
    .toEqual({ height: "420px", top: "12px" });
  await keyboardInput.pressSequentially("mobile typing");
  const forwardedKeysyms = await page.evaluate(() =>
    Reflect.get(globalThis, "__rfbKeys").map(([keysym]: [number]) => keysym),
  );
  expect(forwardedKeysyms).toEqual(
    Array.from("mobile typing", (character) => character.codePointAt(0)),
  );
  await page.evaluate(() => {
    Reflect.set(globalThis, "__rfbKeys", []);
  });
  await page.getByRole("button", { name: "Escape" }).click();
  await page.getByRole("button", { name: "Tab", exact: true }).click();
  await page.getByRole("button", { name: "Left" }).click();
  await page.getByRole("button", { name: "Ctrl", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ctrl", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await keyboardInput.pressSequentially("c");
  await expect
    .poll(() => page.evaluate(() => Reflect.get(globalThis, "__rfbKeys")))
    .toEqual([
      [0xff1b, "Escape"],
      [0xff09, "Tab"],
      [0xff51, "ArrowLeft"],
      [0xffe3, "ControlLeft", true],
      [99, undefined, true],
      [99, undefined, false],
      [0xffe3, "ControlLeft", false],
    ]);
  // Ctrl stays held after the key it went with, until it is tapped again.
  await expect(page.getByRole("button", { name: "Ctrl", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await captureScreenshot(page, testInfo, "mobile-computer-keyboard-open");
  await page.getByRole("button", { name: "Ctrl", exact: true }).click();
  await expect(page.getByRole("button", { name: "Ctrl", exact: true })).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await page.getByRole("button", { name: "Hide keyboard" }).click();
  await expect(keyboardButton).toBeVisible();
  await expect(keyboardField).not.toBeFocused();
  await expect(keyboardField).toHaveAttribute("aria-hidden", "true");
  await expect(page.locator("html")).not.toHaveClass(/mobile-keyboard-open/);
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.documentElement.style.getPropertyValue("--mobile-visual-height"),
      ),
    )
    .toBe("");
});

test("a multi-line paste from the phone keyboard goes straight to the computer", async ({
  page,
}) => {
  await openComputerEmbed(page);
  // Only a computer whose clipboard watcher reads marks pastes the text itself; it says so in
  // its desktop name.
  await page.evaluate(() =>
    (Reflect.get(globalThis, "__rfb") as EventTarget).dispatchEvent(
      new CustomEvent("desktopname", { detail: { name: "rakazo-marked-clipboard" } }),
    ),
  );
  await page.getByRole("button", { name: "Show keyboard" }).click();
  const keyboardInput = page.getByRole("textbox", { name: "Remote computer keyboard input" });
  await expect(keyboardInput).toBeFocused();
  const text = "echo one\necho two\n";
  const pasteNow = `\u0002rakazo-paste-now\u0003${text}`;
  // A clipboard strip commits its text as typed input.
  await keyboardInput.evaluate((element, value) => {
    const input = element as HTMLTextAreaElement;
    input.value += value;
    input.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: value }));
  }, text);
  // The field's own Paste puts the text in the field as a paste; the page never catches the
  // paste event itself.
  await keyboardInput.evaluate((element, value) => {
    const input = element as HTMLTextAreaElement;
    input.value += value;
    input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste" }));
  }, text);
  await expect
    .poll(() => page.evaluate(() => Reflect.get(globalThis, "__rfbClipboard")))
    .toEqual([pasteNow, pasteNow]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(keyboardInput).toBeFocused();
});

test("desktop embed shows only Keys, zoom, fit and hide", async ({ page }) => {
  await openComputerEmbed(page, { touch: false });
  // A mouse has the Keys panel too, for keys the PC keeps for itself.
  for (const name of ["Keys", "Zoom out", "Fit to screen", "Zoom in", "Hide controls"]) {
    await expect(page.getByRole("button", { name, exact: true })).toBeVisible();
  }
  await expect(page.locator("#remote-dock button:visible")).toHaveCount(5);
  await expect(page.getByRole("button", { name: "Show keyboard" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Use direct touch" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Escape" })).toHaveCount(0);
});

/**
 * Every visible dock control is a comfortable target and fully inside the visible area. Keys may
 * be scrolled out of their panel, so the panel itself is what has to fit. Its rows are 40px.
 */
async function expectDockControlsFit(page: Page, visibleHeight?: number) {
  const misplaced = await page.evaluate((height) => {
    const outside = (box: DOMRect) =>
      box.left < 0 ||
      box.top < 0 ||
      box.right > window.innerWidth ||
      box.bottom > (height ?? window.innerHeight);
    const buttons = Array.from(document.querySelectorAll("#remote-dock button"))
      .filter((button) => button.getClientRects().length > 0)
      .map((button) => ({
        name: button.getAttribute("aria-label") ?? button.textContent,
        box: button.getBoundingClientRect(),
        scrolls: button.closest("#mobile-key-bar") !== null,
      }))
      .filter(
        ({ box, scrolls }) =>
          box.width < 44 || box.height < (scrolls ? 40 : 44) || (!scrolls && outside(box)),
      )
      .map(({ name }) => name);
    const panel = document.getElementById("mobile-key-bar");
    const panelOutside =
      panel && panel.getClientRects().length > 0 && outside(panel.getBoundingClientRect());
    return panelOutside ? [...buttons, "Remote keys"] : buttons;
  }, visibleHeight);
  expect(misplaced).toEqual([]);
}

/** Puts a 1280x800 desktop in the page, as a connected noVNC would. */
async function connectDesktop(page: Page) {
  await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 800;
    document.getElementById("screen")?.append(canvas);
    Reflect.get(globalThis, "__rfb").dispatchEvent(new Event("connect"));
  });
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 844, height: 390 },
]) {
  test(`the dock fits and collapses at ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    await openComputerEmbed(page, { viewport });
    await expectDockControlsFit(page);
    await page.getByRole("button", { name: "Keys", exact: true }).click();
    await expect(page.getByRole("button", { name: "Escape" })).toBeVisible();
    await expectDockControlsFit(page);
    await captureScreenshot(page, testInfo, `computer-dock-keys-${viewport.width}`);
    await page.getByRole("button", { name: "Gesture help" }).click();
    await expect(page.getByRole("button", { name: "Escape" })).toHaveCount(0);
    await expectDockControlsFit(page);
    await page.getByRole("button", { name: "Hide controls" }).click();
    await expect(page.getByRole("button", { name: "Zoom in" })).toHaveCount(0);
    await expect(page.locator("#remote-dock button:visible")).toHaveCount(1);
    await expectDockControlsFit(page);
    await page.getByRole("button", { name: "Show controls" }).click();
    await expect(page.getByRole("button", { name: "Zoom in" })).toBeVisible();
  });
}

for (const { width, height, visibleHeight } of [
  { width: 390, height: 844, visibleHeight: 330 },
  { width: 390, height: 844, visibleHeight: 300 },
  { width: 360, height: 640, visibleHeight: 300 },
  { width: 320, height: 568, visibleHeight: 280 },
  { width: 844, height: 390, visibleHeight: 130 },
]) {
  test(`every key is reachable above the keyboard at ${width}x${height}, ${visibleHeight} px visible`, async ({
    page,
  }) => {
    await openComputerEmbed(page, {
      viewport: { width, height },
      visible: { height: visibleHeight, top: 0 },
    });
    await page.getByRole("button", { name: "Show keyboard" }).click();
    const keyboardInput = page.getByRole("textbox", { name: "Remote computer keyboard input" });
    await expect(keyboardInput).toBeFocused();
    await page.getByRole("button", { name: "Keys", exact: true }).click();

    await expectDockControlsFit(page, visibleHeight);
    const reach = await page.locator("#mobile-key-bar").evaluate((panel) => {
      const keys = Array.from(panel.querySelectorAll("[data-key]"));
      const unreachable = keys.filter((key) => {
        key.scrollIntoView({ block: "nearest" });
        const box = key.getBoundingClientRect();
        const bounds = panel.getBoundingClientRect();
        return box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1;
      });
      panel.scrollTop = panel.scrollHeight;
      const modifiers = ["Control", "Alt", "Shift", "Super"].filter((name) => {
        const box = panel.querySelector(`[data-key="${name}"]`)?.getBoundingClientRect();
        const bounds = panel.getBoundingClientRect();
        return !box || box.top < bounds.top - 1 || box.bottom > bounds.bottom + 1;
      });
      return {
        count: keys.length,
        unreachable: unreachable.map((key) => key.getAttribute("data-key")),
        hiddenModifiers: modifiers,
      };
    });
    // Too short for a second row, the modifiers scroll with the keys instead of covering them.
    const pinned = visibleHeight >= 200;
    expect(reach).toEqual({
      count: 40,
      unreachable: [],
      hiddenModifiers: pinned ? [] : ["Control", "Alt", "Shift", "Super"],
    });
    expect(await page.evaluate(() => [window.scrollX, window.scrollY])).toEqual([0, 0]);
    await expect(keyboardInput).toBeFocused();

    // V10, V11: the panel really leaves the share of the stage the view treats as clear.
    const panelBox = await page.locator("#mobile-key-bar").boundingBox();
    if (!panelBox) throw new Error("The Keys panel has no box");
    expect(panelBox.y).toBeGreaterThanOrEqual(visibleHeight * 0.4 - 1);
    expect(panelBox.height).toBeGreaterThanOrEqual(48);
    expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(visibleHeight);

    await page.getByRole("button", { name: "Keys", exact: true }).click();
    await expect(page.getByRole("button", { name: "Zoom in" })).toBeVisible();
  });
}

test("a mouse on a touch laptop keeps zoom after it takes over", async ({ page }) => {
  await openComputerEmbed(page, { viewport: { width: 1280, height: 800 } });
  await connectDesktop(page);
  const screen = page.locator("#screen");
  const zoomIn = page.getByRole("button", { name: "Zoom in" });
  await expect(screen).toHaveCSS("width", "1280px");
  await page.mouse.move(300, 300);
  await page.mouse.move(340, 320);
  await expect(page.getByRole("button", { name: "Use trackpad" })).toBeVisible();
  await expect(zoomIn).toBeEnabled();
  await zoomIn.click();
  await expect(screen).toHaveCSS("width", "1920px");
  await page.mouse.move(360, 340);
  await page.mouse.move(380, 360);
  await expect(zoomIn).toBeEnabled();
  await expect(screen).toHaveCSS("width", "1920px");
  await page.getByRole("button", { name: "Fit to screen" }).click();
  await expect(screen).toHaveCSS("width", "1280px");

  await page.getByRole("button", { name: "Use trackpad" }).click();
  await page.getByRole("button", { name: "Use direct touch" }).click();
  await expect(zoomIn).toBeDisabled();
});

test.describe("with a real touchscreen", () => {
  test.use({ hasTouch: true });

  test("a tap on a dimmed zoom control keeps the phone keyboard open", async ({ page }) => {
    await openComputerEmbed(page);
    await page.getByRole("button", { name: "Use direct touch" }).tap();
    await page.getByRole("button", { name: "Show keyboard" }).tap();
    const keyboardInput = page.getByRole("textbox", { name: "Remote computer keyboard input" });
    await expect(keyboardInput).toBeFocused();
    const zoomIn = page.getByRole("button", { name: "Zoom in" });
    await expect(zoomIn).toBeDisabled();
    const box = await zoomIn.boundingBox();
    if (!box) throw new Error("Zoom in has no box");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await expect(keyboardInput).toBeFocused();
    await expect(page.locator("html")).toHaveClass(/mobile-keyboard-open/);
  });
});

test("view-only previews expose no keyboard or touch controls", async ({ page }) => {
  await openComputerEmbed(page, { viewOnly: true });
  for (const name of ["Show keyboard", "Use direct touch", "Zoom in", "Escape", "Ctrl"]) {
    await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole("textbox", { name: "Remote computer keyboard input" })).toHaveCount(
    0,
  );
  expect(await page.evaluate(() => Reflect.get(globalThis, "__rfbKeys"))).toEqual([]);
});
