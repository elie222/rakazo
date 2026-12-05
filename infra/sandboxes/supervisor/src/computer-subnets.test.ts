import { describe, expect, it } from "vitest";
import { freeComputerSubnet, resolveComputerSubnets } from "./computer-subnets.js";

describe("computer subnets", () => {
  const range = resolveComputerSubnets("10.213.0.0/16");

  it("skips subnets any existing network overlaps, including wider ones", () => {
    expect(freeComputerSubnet(range, ["10.213.0.0/25", "10.213.0.130/32", "fd00::/64"])).toBe(
      "10.213.0.192/26",
    );
  });

  it("jumps past a wide occupied range instead of stepping through it", () => {
    const wide = resolveComputerSubnets("0.0.0.0/0");
    expect(freeComputerSubnet(wide, ["0.0.0.0/1", "128.0.0.0/26"])).toBe("128.0.0.64/26");
  });

  it("reports no subnet once the range is full", () => {
    expect(freeComputerSubnet(range, ["10.0.0.0/8"])).toBeUndefined();
  });

  it("rejects a range too small for one computer network", () => {
    expect(() => resolveComputerSubnets("10.213.0.0/27")).toThrow(/SANDBOX_COMPUTER_SUBNETS/);
    expect(() => resolveComputerSubnets("not-a-cidr")).toThrow(/SANDBOX_COMPUTER_SUBNETS/);
    expect(() => resolveComputerSubnets("10.213.0.0/")).toThrow(/SANDBOX_COMPUTER_SUBNETS/);
    expect(() => resolveComputerSubnets("10.213.0.0/16/8")).toThrow(/SANDBOX_COMPUTER_SUBNETS/);
  });
});
