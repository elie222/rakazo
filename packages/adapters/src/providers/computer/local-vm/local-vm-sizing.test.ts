import { describe, expect, it } from "vitest";
import { localVmMemoryArgument, localVmSizing } from "./local-vm-sizing.js";

describe("localVmSizing", () => {
  it.each([
    ["8g", "2", { memoryGb: 8, cpus: 2 }],
    ["8GB", "4", { memoryGb: 8, cpus: 4 }],
    ["8GiB", "8", { memoryGb: 8, cpus: 8 }],
    ["3072m", "3", { memoryGb: 3, cpus: 3 }],
    ["1536MiB", "5", { memoryGb: 1.5, cpus: 5 }],
    ["512M", "1", { memoryGb: 0.5, cpus: 1 }],
    ["1.25gb", "6", { memoryGb: 1.25, cpus: 6 }],
    ["1048576k", "2", { memoryGb: 1, cpus: 2 }],
    ["96kb", "2", { memoryGb: 96 / 1024 ** 2, cpus: 2 }],
    ["2048kib", "2", { memoryGb: 2 / 1024, cpus: 2 }],
    ["8589934592", "2", { memoryGb: 8, cpus: 2 }],
    ["536870912b", "2", { memoryGb: 0.5, cpus: 2 }],
    [" 1.5GiB ", " 3 ", { memoryGb: 1.5, cpus: 3 }],
  ] as const)("parses %s memory and %s cpus", (memory, cpus, expected) => {
    expect(localVmSizing(memory, cpus)).toEqual(expected);
  });

  it("allows arbitrary non-preset sizing", () => {
    expect(localVmSizing("7.5g", "12")).toEqual({ memoryGb: 7.5, cpus: 12 });
    expect(localVmSizing("768MiB", "3")).toEqual({ memoryGb: 0.75, cpus: 3 });
  });

  it.each([
    "",
    "   ",
    "0",
    "0g",
    "0.0GiB",
    "-1g",
    "1.5",
    "0.5",
    "8x",
    "1e3g",
    "NaN",
    "Infinity",
    "g",
    "1.2.3g",
    "9007199254740992",
  ])("rejects invalid memory %j", (memory) => {
    expect(() => localVmSizing(memory, "2")).toThrow(/memory/i);
  });

  it.each(["", " ", "0", "-1", "1.5", "2.0", "two", "NaN", "Infinity", "1e2", "9007199254740992"])(
    "rejects invalid cpus %j",
    (cpus) => {
      expect(() => localVmSizing("2g", cpus)).toThrow(/cpus/i);
    },
  );
});

describe("localVmMemoryArgument", () => {
  it("uses whole GB suffixes and exact byte counts for fractional GB", () => {
    expect(localVmMemoryArgument(8)).toBe("8g");
    expect(localVmMemoryArgument(3)).toBe("3g");
    expect(localVmMemoryArgument(1.5)).toBe("1610612736");
    expect(localVmMemoryArgument(0.5)).toBe("536870912");
    expect(localVmMemoryArgument(0.75)).toBe("805306368");
    expect(localVmMemoryArgument(1 / 1024)).toBe("1048576");
  });

  it("round-trips non-preset and unit-derived sizes through localVmSizing", () => {
    for (const memory of ["1.5g", "1536MiB", "3072m", "512M", "1073741824", "1.25GiB"]) {
      const sized = localVmSizing(memory, "3");
      expect(localVmSizing(localVmMemoryArgument(sized.memoryGb), "3")).toEqual(sized);
    }
  });

  it.each([0, -0, -1, -1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects invalid sizing %s",
    (memoryGb) => {
      expect(() => localVmMemoryArgument(memoryGb)).toThrow(/memory/i);
    },
  );
});
