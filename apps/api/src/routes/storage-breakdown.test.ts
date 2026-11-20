import { describe, expect, it } from "vitest";
import { buildStorageBreakdown } from "./storage-breakdown.js";

describe("buildStorageBreakdown", () => {
  it("groups by bot and file family, largest first", () => {
    const result = buildStorageBreakdown(
      [
        { id: "a1", rootArtifactId: null, name: "report.pdf", size: 100, botId: "b1" },
        { id: "a2", rootArtifactId: "a1", name: "report.pdf", size: 150, botId: "b1" },
        { id: "a3", rootArtifactId: null, name: "pic.png", size: 400, botId: "b2" },
        { id: "a4", rootArtifactId: null, name: "gone.txt", size: 5, botId: null },
      ],
      [
        { id: "b1", name: "Alpha" },
        { id: "b2", name: "Beta" },
      ],
      1000,
    );
    expect(result.homeBytes).toBe(1000);
    expect(result.bots.map((b) => [b.name, b.bytes, b.files])).toEqual([
      ["Beta", 400, 1],
      ["Alpha", 250, 2],
      [null, 5, 1],
    ]);
    expect(result.files[0]).toMatchObject({ id: "a3", bytes: 400 });
    expect(result.files[1]).toMatchObject({ id: "a1", bytes: 250, versions: 2 });
  });
});
