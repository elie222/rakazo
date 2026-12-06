import { describe, expect, it } from "vitest";
import { computerLoadParts } from "./computer-load.js";

const GIB = 1024 ** 3;

describe("computerLoadParts", () => {
  it("rounds memory to one decimal and drops a zero one", () => {
    expect(
      computerLoadParts({ cpuPercent: 23, memUsedBytes: 3.14 * GIB, memTotalBytes: 8 * GIB }),
    ).toEqual({ cpu: 23, memPercent: 39, used: "3.1", total: "8" });
    expect(
      computerLoadParts({ cpuPercent: 0, memUsedBytes: 0, memTotalBytes: 15.96 * GIB }),
    ).toEqual({ cpu: 0, memPercent: 0, used: "0", total: "16" });
  });
});
