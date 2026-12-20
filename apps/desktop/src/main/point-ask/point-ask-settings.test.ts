import { describe, expect, it } from "vitest";
import {
  defaultPointPrefs,
  launchCommand,
  liveApproval,
  parsePointPrefs,
  pointShortcut,
} from "./point-ask-settings.js";

describe("parsePointPrefs", () => {
  const fallback = defaultPointPrefs("linux");

  it("keeps valid saved values and drops the rest", () => {
    expect(
      parsePointPrefs(
        JSON.stringify({ shortcut: false, accelerator: "Shift+A", tray: false, panel: { x: 4 } }),
        fallback,
      ),
    ).toEqual({ ...fallback, shortcut: false, tray: false });
    expect(
      parsePointPrefs(
        JSON.stringify({ accelerator: "Super+P", panel: { x: 10, y: -20 } }),
        fallback,
      ),
    ).toEqual({ ...fallback, accelerator: "Super+P", panel: { x: 10, y: -20 } });
  });

  it("restores interrupted setup with its custom shortcut and ignores unknown steps", () => {
    const prefs = { ...fallback, shortcut: true, accelerator: "Alt+P", setup: "permissions" };
    expect(parsePointPrefs(JSON.stringify(prefs), fallback)).toEqual(prefs);
    expect(parsePointPrefs('{"setup":"invalid"}', fallback)).toEqual(fallback);
  });

  it("falls back on a missing or broken file", () => {
    expect(parsePointPrefs(null, fallback)).toBe(fallback);
    expect(parsePointPrefs("{", fallback)).toBe(fallback);
  });
});

describe("pointShortcut", () => {
  const prefs = { ...defaultPointPrefs("linux"), shortcut: true };
  function keys(refused: string[]) {
    const held = new Set<string>();
    return {
      held,
      register: (accelerator: string) =>
        !refused.includes(accelerator) && held.add(accelerator).size > 0,
      unregister: (accelerator: string) => void held.delete(accelerator),
      isRegistered: (accelerator: string) => held.has(accelerator),
    };
  }

  it("allows tray changes while a shortcut is taken but retries it during setup", () => {
    const shortcut = pointShortcut(
      keys([prefs.accelerator]),
      () => {},
      () => false,
    );
    expect(shortcut.bind(prefs)).toBe(false);
    expect(shortcut.needsRebind("settings", prefs, { ...prefs, tray: false })).toBe(false);
    expect(shortcut.needsRebind("setup", prefs, { ...prefs, setup: "done" })).toBe(true);
    expect(shortcut.needsRebind("settings", prefs, { ...prefs, accelerator: "Alt+P" })).toBe(true);
  });

  it("accepts a chord the system refuses when the compositor delivers it", () => {
    let compositor = true;
    const shortcut = pointShortcut(
      keys([prefs.accelerator, "Super+P"]),
      () => {},
      () => compositor,
    );
    expect(shortcut.bind(prefs)).toBe(true);
    expect(shortcut.bind({ ...prefs, tray: false, accelerator: "Super+P" })).toBe(true);
    expect(shortcut.active).toBe(true);
    expect(shortcut.bind({ ...prefs, shortcut: false })).toBe(true);
    expect(shortcut.active).toBe(false);
    compositor = false;
    expect(shortcut.bind(prefs)).toBe(false);
  });

  it("holds one chord at a time and gives back a refused change", () => {
    const system = keys(["Super+P"]);
    const shortcut = pointShortcut(
      system,
      () => {},
      () => false,
    );
    expect(shortcut.bind(prefs)).toBe(true);
    expect(shortcut.bind({ ...prefs, accelerator: "Super+P" })).toBe(false);
    expect(shortcut.bind(prefs)).toBe(true);
    expect(shortcut.bind({ ...prefs, accelerator: "Shift+A" })).toBe(true);
    expect([...system.held]).toEqual(["Shift+A"]);
  });
});

describe("launchCommand", () => {
  it("prefers the AppImage and quotes paths with spaces", () => {
    expect(launchCommand({ APPIMAGE: "/home/me/Rakazo.AppImage" }, "/tmp/x")).toBe(
      "/home/me/Rakazo.AppImage --point-ask",
    );
    expect(launchCommand({}, "/opt/My Apps/it's/rakazo")).toBe(
      "'/opt/My Apps/it'\\''s/rakazo' --point-ask",
    );
  });
});

it("remembers Live only for the approved device profile, account, space and voice recipients", () => {
  const prefs = defaultPointPrefs("darwin");
  const origin = "https://example.org";
  const owner = "member";
  const recipient = { key: "voice", name: "Voice", allowed: false };
  const first = { scope: "space", version: "1", recipients: [recipient] };
  const { key, remembered } = liveApproval(prefs, origin, owner, first);
  expect(remembered).toBe(false);
  const saved = parsePointPrefs(
    JSON.stringify({ ...prefs, liveConsent: key, handsFree: true }),
    prefs,
  );
  expect(saved.handsFree).toBe(true);
  expect(
    parsePointPrefs(JSON.stringify({ ...prefs, handsFree: true }), prefs).handsFree,
  ).toBeUndefined();
  expect(
    parsePointPrefs(JSON.stringify({ ...prefs, liveConsent: key }), prefs).handsFree,
  ).toBeUndefined();
  const approved = { ...first, recipients: [{ ...recipient, allowed: true }] };
  expect(liveApproval(saved, origin, owner, approved).remembered).toBe(true);
  expect(liveApproval(saved, origin, owner, first).remembered).toBe(false);
  expect(liveApproval(saved, origin, "other", approved).remembered).toBe(false);
  expect(liveApproval(saved, "https://other.example.org", owner, approved).remembered).toBe(false);
  for (const change of [
    { scope: "other" },
    { version: "2" },
    { recipients: [{ ...recipient, allowed: true, key: "other" }] },
  ]) {
    expect(liveApproval(saved, origin, owner, { ...approved, ...change }).remembered).toBe(false);
  }
  expect(liveApproval(prefs, origin, owner, approved).remembered).toBe(false);
});
