import { describe, expect, it } from "vitest";
import { filterMcpSourcePresets } from "./mcp-source-presets-filter.js";

const PRESETS = [
  { id: "linear", name: "Linear", description: "Track issues and cycles", tags: ["tickets"] },
  { id: "github", name: "GitHub", description: "Repositories and pull requests", tags: ["git"] },
  { id: "gmail", name: "Gmail", description: "Read and send email", category: "communication" },
];

describe("filterMcpSourcePresets", () => {
  it("filters case-insensitively across id, name, description, category, and tags", () => {
    expect(filterMcpSourcePresets(PRESETS, { query: "EMAIL" }).map((p) => p.id)).toEqual(["gmail"]);
    expect(filterMcpSourcePresets(PRESETS, { query: "tickets" }).map((p) => p.id)).toEqual([
      "linear",
    ]);
    expect(filterMcpSourcePresets(PRESETS, { query: "communication" }).map((p) => p.id)).toEqual([
      "gmail",
    ]);
  });

  it("annotates connected status and orders connected presets first", () => {
    const result = filterMcpSourcePresets(PRESETS, { connectedIds: ["linear"] });
    expect(result.map((p) => ({ id: p.id, connected: p.connected }))).toEqual([
      { id: "linear", connected: true },
      { id: "github", connected: false },
      { id: "gmail", connected: false },
    ]);
  });
});
