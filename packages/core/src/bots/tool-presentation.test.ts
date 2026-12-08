import { BUILTIN_TOOL_NAMES } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { ToolActivityPresentation } from "./tool-presentation.js";
import {
  ACTIVITY_STILL_WORKING_MS,
  ACTIVITY_TIMER_SHOW_MS,
  BUILTIN_TOOL_ICONS,
  formatActivityElapsed,
  formatActivityPresentation,
  formatToolDisplayName,
  toolIconForName,
} from "./tool-presentation.js";

describe("tool-presentation", () => {
  it("maps every built-in tool to a semantic icon", () => {
    for (const name of BUILTIN_TOOL_NAMES) {
      expect(BUILTIN_TOOL_ICONS[name]).toBeTruthy();
      expect(toolIconForName(name)).toBe(BUILTIN_TOOL_ICONS[name]);
    }
  });

  it("formats raw tool identifiers into crisp display names", () => {
    expect(formatToolDisplayName("draft_tweet")).toBe("Draft Tweet");
    expect(formatToolDisplayName("mcp__brex__list_expenses")).toBe("Brex: List Expenses");
    expect(formatToolDisplayName("image_to_svg")).toBe("Image To SVG");
    expect(formatToolDisplayName("GMAIL_SEND_EMAIL")).toBe("Gmail Send Email");
  });

  it("infers semantic icons for external and MCP tools", () => {
    expect(toolIconForName("draft_tweet")).toBe("pen-line");
    expect(toolIconForName("post_tweet")).toBe("message");
    expect(toolIconForName("GMAIL_SEND_EMAIL")).toBe("mail");
    expect(toolIconForName("mcp__brex__list_expenses")).toBe("shopping-bag");
    expect(toolIconForName("unknown_custom_gizmo")).toBe("wrench");
  });

  it("turns raw Using <tool> live activity strings into icon + clean title", () => {
    const draft: ToolActivityPresentation = formatActivityPresentation("Using draft_tweet");
    expect(draft).toEqual({
      icon: "pen-line",
      text: "Draft Tweet",
    });
    expect(formatActivityPresentation("Using brex: list_expenses")).toEqual({
      icon: "shopping-bag",
      text: "Brex: List Expenses",
    });
    expect(formatActivityPresentation("Searching the web: rakazo")).toEqual({
      icon: "search",
      text: "Searching the web: rakazo",
    });
    expect(formatActivityPresentation("Reading notes/plan.md")).toEqual({
      icon: "file-text",
      text: "Reading file",
    });
    expect(formatActivityPresentation("Reading notes")).toEqual({
      icon: "file-text",
      text: "Reading notes",
    });
    expect(
      formatActivityPresentation(
        "Running: cd ~/bot-home/bots/abc123 && ls -la attachments/ && md5sum attachments/cat.png",
      ),
    ).toEqual({
      icon: "terminal",
      text: "Running command",
    });
    expect(formatActivityPresentation("Running on your computer: ls ~/Desktop")).toEqual({
      icon: "terminal",
      text: "Running on your computer",
    });
    expect(formatActivityPresentation("Deleting shared memory: team/notes")).toEqual({
      icon: "brain",
      text: "Deleting shared memory",
    });
    expect(formatActivityPresentation("Writing /tmp/output.svg")).toEqual({
      icon: "file-text",
      text: "Writing file",
    });
    expect(formatActivityPresentation("Listing .")).toEqual({
      icon: "folder",
      text: "Listing files",
    });
    expect(formatActivityPresentation("Attaching attachments/cat.svg")).toEqual({
      icon: "folder",
      text: "Attaching file",
    });
    expect(formatActivityPresentation("Opening /workspace/report.pdf")).toEqual({
      icon: "file-text",
      text: "Opening file",
    });
    expect(formatActivityPresentation("Reading page: https://rakazo.ai")).toEqual({
      icon: "globe",
      text: "Reading page: https://rakazo.ai",
    });
    expect(formatActivityPresentation("Thinking…")).toEqual({
      icon: null,
      text: "Thinking…",
    });
    expect(formatActivityPresentation("Running Morning Brief…")).toEqual({
      icon: null,
      text: "Running Morning Brief…",
    });
  });

  it("formats elapsed time cues for long-running activities", () => {
    expect(formatActivityElapsed(0)).toBeNull();
    expect(formatActivityElapsed(ACTIVITY_TIMER_SHOW_MS - 1)).toBeNull();
    expect(formatActivityElapsed(ACTIVITY_TIMER_SHOW_MS)).toBe("5s");
    expect(formatActivityElapsed(ACTIVITY_STILL_WORKING_MS - 1)).toBe("19s");
    expect(formatActivityElapsed(ACTIVITY_STILL_WORKING_MS)).toBe("Still working (20s)");
    expect(formatActivityElapsed(65_000)).toBe("Still working (1m 5s)");
  });
});
