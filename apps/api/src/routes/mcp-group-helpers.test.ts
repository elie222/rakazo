import { describe, expect, it } from "vitest";
import { otherGroupServersWhere } from "./mcp-group-helpers.js";

describe("otherGroupServersWhere", () => {
  it("keeps the caller's own servers in the filter", () => {
    const where = otherGroupServersWhere(
      {
        userId: "user-1",
        spaceId: "space-1",
        email: "user-1@example.test",
        isDeploymentOwner: false,
      },
      "workspace",
      "server-1",
    );
    const stored = JSON.parse(JSON.stringify(where)) as {
      OR?: unknown;
      AND: [unknown, { groupKey: string; id: { not: string } }];
    };

    expect(stored.OR).toBeUndefined();
    expect(stored.AND[1]).toEqual({ groupKey: "workspace", id: { not: "server-1" } });
    expect(JSON.stringify(stored.AND[0])).toContain("user-1");
  });
});
