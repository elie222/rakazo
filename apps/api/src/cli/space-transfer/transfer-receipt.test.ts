import type { PoolClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { organizationsLeaving } from "./transfer-receipt.js";
import type { Catalog } from "./transfer-selection.js";

describe("organizationsLeaving", () => {
  it("ignores foreign keys whose table name matches an Object.prototype property", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ id: "org-1" }] });
    const client = { query } as unknown as PoolClient;
    const catalog: Catalog = {
      tables: new Map(),
      foreignKeys: [
        {
          name: "toString_organization_fkey",
          table: "toString",
          columns: ["organizationId"],
          references: "organization",
          referencedColumns: ["id"],
        },
      ],
    };

    Object.defineProperty(Object.prototype.toString, "skip", {
      value: "inherited",
      configurable: true,
    });
    try {
      const result = await organizationsLeaving(client, catalog, {
        spaceIds: ["space-1"],
        userIds: ["user-1"],
        organizationIds: ["org-1"],
      });
      expect(result).toEqual({ leaving: ["org-1"], kept: [] });
      expect(query).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(Object.prototype.toString, "skip");
    }
  });
});
