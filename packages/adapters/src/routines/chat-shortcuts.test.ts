import { describe, expect, it } from "vitest";
import type { ChatShortcutRule } from "./chat-shortcuts.js";
import {
  MAX_CHAT_SHORTCUT_TIMEOUT_MS,
  matchChatShortcut,
  normalizeShortcutTrigger,
  resolveChatShortcutOutcome,
  validateChatShortcutRule,
} from "./chat-shortcuts.js";

const goodnightShortcut: ChatShortcutRule = {
  id: "sc-1",
  name: "Goodnight",
  triggers: ["gn", "Good night"],
  command: "./scripts/goodnight.sh",
  preApproved: true,
  enabled: true,
};

describe("normalizeShortcutTrigger", () => {
  it("trims surrounding spaces and ignores case", () => {
    expect(normalizeShortcutTrigger("  GN  ")).toBe("gn");
    expect(normalizeShortcutTrigger("\tGood Night\n")).toBe("good night");
  });
});

describe("validateChatShortcutRule", () => {
  it("accepts a valid shortcut rule", () => {
    expect(validateChatShortcutRule(goodnightShortcut)).toEqual([]);
    expect(validateChatShortcutRule({ ...goodnightShortcut, timeoutMs: 10_000 })).toEqual([]);
  });

  it("rejects empty names, commands, triggers, duplicates, and out-of-range timeouts", () => {
    expect(validateChatShortcutRule({ ...goodnightShortcut, name: "  " })).toHaveLength(1);
    expect(validateChatShortcutRule({ ...goodnightShortcut, command: "" })).toHaveLength(1);
    expect(validateChatShortcutRule({ ...goodnightShortcut, triggers: [] })).toHaveLength(1);
    expect(validateChatShortcutRule({ ...goodnightShortcut, triggers: ["gn", " GN "] })).toEqual([
      "Duplicate shortcut trigger: gn",
    ]);
    expect(validateChatShortcutRule({ ...goodnightShortcut, timeoutMs: 0 })).toHaveLength(1);
    expect(
      validateChatShortcutRule({
        ...goodnightShortcut,
        timeoutMs: MAX_CHAT_SHORTCUT_TIMEOUT_MS + 1,
      }),
    ).toHaveLength(1);
  });
});

describe("matchChatShortcut", () => {
  it("matches exact owner messages ignoring case and surrounding spaces", () => {
    expect(
      matchChatShortcut({ text: "  GN ", isOwner: true, shortcuts: [goodnightShortcut] }),
    ).toEqual(goodnightShortcut);
    expect(
      matchChatShortcut({ text: "good night", isOwner: true, shortcuts: [goodnightShortcut] }),
    ).toEqual(goodnightShortcut);
  });

  it("rejects non-owner messages, disabled rules, and partial matches", () => {
    expect(
      matchChatShortcut({ text: "gn", isOwner: false, shortcuts: [goodnightShortcut] }),
    ).toBeNull();
    expect(
      matchChatShortcut({
        text: "gn",
        isOwner: true,
        shortcuts: [{ ...goodnightShortcut, enabled: false }],
      }),
    ).toBeNull();
    expect(
      matchChatShortcut({ text: "gn please", isOwner: true, shortcuts: [goodnightShortcut] }),
    ).toBeNull();
  });
});

describe("resolveChatShortcutOutcome", () => {
  it("replies directly with stdout when the command exits 0", () => {
    expect(
      resolveChatShortcutOutcome({
        message: "gn",
        command: "./scripts/goodnight.sh",
        result: { exitCode: 0, stdout: "  done\n", stderr: "", timedOut: false },
      }),
    ).toEqual({ mode: "reply", text: "done" });
  });

  it("falls back to the model with context on non-zero exit or timeout", () => {
    const failed = resolveChatShortcutOutcome({
      message: "gn",
      command: "./scripts/goodnight.sh",
      result: { exitCode: 1, stdout: "", stderr: "alarm offline", timedOut: false },
    });
    expect(failed.mode).toBe("fallback");
    if (failed.mode === "fallback") {
      expect(failed.reason).toBe("exit_code");
      expect(failed.prompt).toContain("gn");
      expect(failed.prompt).toContain("./scripts/goodnight.sh");
      expect(failed.prompt).toContain("exited with code 1");
      expect(failed.prompt).toContain("alarm offline");
    }

    const timedOut = resolveChatShortcutOutcome({
      message: "gn",
      command: "./scripts/goodnight.sh",
      result: { exitCode: null, stdout: "x".repeat(5_000), stderr: "", timedOut: true },
    });
    expect(timedOut.mode).toBe("fallback");
    if (timedOut.mode === "fallback") {
      expect(timedOut.reason).toBe("timeout");
      expect(timedOut.prompt).toContain("timed out");
      expect(timedOut.prompt).toContain("[truncated]");
    }
  });
});
