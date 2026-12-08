import type { ToolIconName } from "@rakazo/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ToolActivityChip, ToolIcon } from "./tool-activity-chip";

const ALL_TOOL_ICON_NAMES: readonly ToolIconName[] = [
  "terminal",
  "monitor",
  "globe",
  "search",
  "file-text",
  "folder",
  "mail",
  "calendar",
  "check-square",
  "kanban",
  "clock",
  "image",
  "video",
  "bar-chart",
  "layout",
  "brain",
  "key",
  "plug",
  "bot",
  "message",
  "pen-line",
  "phone",
  "shopping-bag",
  "sparkles",
  "sliders",
  "wrench",
];

describe("ToolIcon", () => {
  it("renders a hidden svg for every semantic tool icon name", () => {
    expect(ALL_TOOL_ICON_NAMES).toHaveLength(26);
    for (const name of ALL_TOOL_ICON_NAMES) {
      const html = renderToStaticMarkup(<ToolIcon name={name} />);
      expect(html).toContain("<svg");
      expect(html).toContain('aria-hidden="true"');
      expect(html).toContain('stroke-width="1.8"');
    }
  });
});

describe("ToolActivityChip", () => {
  it("renders a pill with icon, shimmering label, and data-slot", () => {
    const html = renderToStaticMarkup(
      <ToolActivityChip icon="search" label="Searching the web: rakazo" />,
    );
    expect(html).toContain('data-slot="tool-activity-chip"');
    expect(html).toContain("<svg");
    expect(html).toContain("text-shimmer");
    expect(html).toContain("Searching the web: rakazo");
  });

  it("supports disabling shimmer and rendering optional elapsed text", () => {
    const html = renderToStaticMarkup(
      <ToolActivityChip
        icon="terminal"
        label="Running command"
        elapsed="Still working (34s)"
        shimmer={false}
      />,
    );
    expect(html).toContain('data-slot="tool-activity-chip"');
    expect(html).not.toContain("text-shimmer");
    expect(html).toContain("Running command");
    expect(html).toContain("Still working (34s)");
    expect(html).toContain("tabular-nums");
  });
});
