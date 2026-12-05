import { stepScreenshotMimeType } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { buildStorageBreakdown } from "./storage-breakdown.js";

const file = (
  id: string,
  size: number,
  extra: {
    rootArtifactId?: string | null;
    name?: string;
    botId?: string | null;
    mimeType?: string;
    spaceId?: string;
  } = {},
) => ({
  id,
  rootArtifactId: extra.rootArtifactId ?? null,
  name: extra.name ?? `${id}.txt`,
  size,
  botId: extra.botId === undefined ? "b1" : extra.botId,
  mimeType: extra.mimeType ?? "text/plain",
  spaceId: extra.spaceId ?? "space-1",
});

describe("buildStorageBreakdown", () => {
  it("groups by bot and file family, largest first", () => {
    const result = buildStorageBreakdown(
      [
        file("a1", 100, { name: "report.pdf", botId: "b1" }),
        file("a2", 150, { rootArtifactId: "a1", name: "report.pdf", botId: "b1" }),
        file("a3", 400, { name: "pic.png", botId: "b2" }),
        file("a4", 5, { name: "gone.txt", botId: null }),
      ],
      [
        { id: "b1", name: "Alpha" },
        { id: "b2", name: "Beta" },
      ],
      1000,
      { memberSpaces: new Set(["space-1"]) },
    );
    expect(result.homeBytes).toBe(1000);
    expect(result.keptBytes).toBe(0);
    expect(result.sharedBytes).toBe(0);
    expect(result.bots.map((b) => [b.name, b.bytes, b.files])).toEqual([
      ["Beta", 400, 1],
      ["Alpha", 250, 2],
      [null, 5, 1],
    ]);
    expect(result.files[0]).toMatchObject({ id: "a3", bytes: 400 });
    expect(result.files[1]).toMatchObject({ id: "a1", bytes: 250, versions: 2 });
  });

  it("keeps screenshots, left Spaces and shared families out of the delete list", () => {
    const result = buildStorageBreakdown(
      [
        file("shot", 80, { mimeType: stepScreenshotMimeType("image/png"), botId: "b1" }),
        file("left", 30, { spaceId: "space-left", botId: "b9" }),
        file("shared-root", 40, { name: "notes.txt", botId: "b1" }),
        file("mine", 10, { name: "solo.txt", botId: "b1" }),
      ],
      [{ id: "b1", name: "Alpha" }],
      0,
      { memberSpaces: new Set(["space-1"]), sharedFamilies: new Set(["shared-root"]) },
    );
    expect(result.keptBytes).toBe(110);
    expect(result.sharedBytes).toBe(40);
    expect(result.bots).toEqual([{ botId: "b1", name: "Alpha", bytes: 10, files: 1 }]);
    expect(result.files).toEqual([
      { id: "mine", name: "solo.txt", botId: "b1", bytes: 10, versions: 1 },
    ]);
  });
});
