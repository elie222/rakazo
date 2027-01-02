import { describe, expect, it } from "vitest";
import { computerNeedsExclusiveLease } from "./run-computer.js";

describe("computerNeedsExclusiveLease", () => {
  it("allows shell and workspace file tools to run without an exclusive screen lease", () => {
    for (const tool of [
      "shell",
      "read_file",
      "write_file",
      "list_files",
      "attach_file",
      "render_plot",
    ]) {
      expect(computerNeedsExclusiveLease("tool", tool)).toBe(false);
    }
    expect(computerNeedsExclusiveLease("script")).toBe(false);
  });

  it("requires an exclusive screen lease for GUI, browser, takeover, and unknown tools", () => {
    for (const tool of [
      "computer_observe",
      "computer_act",
      "open_path",
      "launch_app",
      "browser_act",
      "browser_open",
      "browser_observe",
      "unknown_custom_tool",
    ]) {
      expect(computerNeedsExclusiveLease("tool", tool)).toBe(true);
    }
    expect(computerNeedsExclusiveLease("tool")).toBe(true);
    expect(computerNeedsExclusiveLease("takeover")).toBe(true);
  });
});
