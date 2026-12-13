import { EgressPolicySchema, parseEgressHost } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import {
  computerChainRules,
  governedBaseRules,
  listedComputerChains,
} from "./governed-egress-rules.js";

const now = new Date("2026-01-01T00:00:00Z");
const later = "2026-01-01T00:10:00.000Z";

describe("governed egress rules", () => {
  it("parses addresses, CIDRs and names, refusing anything else", () => {
    expect(parseEgressHost("10.1.2.3")).toEqual({ kind: "address", cidr: "10.1.2.3/32" });
    expect(parseEgressHost("10.1.0.0/16")).toEqual({ kind: "address", cidr: "10.1.0.0/16" });
    expect(parseEgressHost("API.Example.com.")).toEqual({
      kind: "name",
      name: "api.example.com",
    });
    for (const bad of ["10.1.2.3/33", "::1", "a b", "-x.com", "x.com/1", "http://x.com"])
      expect(parseEgressHost(bad)).toBeUndefined();
  });

  it("denies everything when there are no grants", () => {
    const { restore, grants } = computerChainRules("rakazo-cabc1234", [], new Map(), [], now);
    expect(grants).toEqual([]);
    expect(restore.split("\n").filter((line) => line.startsWith("-A"))).toEqual([
      "-A RKZ-abc1234 -j DROP",
    ]);
  });

  it("opens each grant's addresses until its expiry, then drops the rest", () => {
    const { restore, grants } = computerChainRules(
      "rakazo-cabc1234",
      [
        {
          id: "g1",
          expiresAt: later,
          destinations: [
            { host: "203.0.113.5", ports: [443] },
            { host: "api.example.com", protocol: "any" },
          ],
        },
        { id: "old", expiresAt: "2025-12-31T23:00:00.000Z", destinations: [{ host: "1.2.3.4" }] },
      ],
      new Map([["api.example.com", ["198.51.100.7", "2001:db8::1"]]]),
      ["1.1.1.1"],
      now,
    );
    const rules = restore.split("\n").filter((line) => line.startsWith("-A"));
    const tail =
      '-m time --datestop 2026-01-01T00:10:00 -m comment --comment "grant:g1" -j ACCEPT';
    expect(rules).toEqual([
      `-A RKZ-abc1234 -d 203.0.113.5/32 -p tcp -m multiport --dports 443 ${tail}`,
      `-A RKZ-abc1234 -d 198.51.100.7/32 ${tail}`,
      // A name lets the computer ask its resolver for as long as the grant lasts.
      `-A RKZ-abc1234 -d 1.1.1.1/32 -p udp --dport 53 ${tail}`,
      `-A RKZ-abc1234 -d 1.1.1.1/32 -p tcp --dport 53 ${tail}`,
      "-A RKZ-abc1234 -j DROP",
    ]);
    expect(grants).toEqual([
      { id: "g1", expiresAt: later, addresses: ["203.0.113.5/32", "198.51.100.7/32"] },
    ]);
  });

  it("jumps each computer's bridge to its chain before the catch-all drop", () => {
    const rules = governedBaseRules(["RKZ-bbb2222", "RKZ-aaa1111"])
      .split("\n")
      .filter((line) => line.startsWith("-A RAKAZO-GOVERNED "));
    expect(rules.slice(-3)).toEqual([
      "-A RAKAZO-GOVERNED -i rakazo-caaa1111 -j RKZ-aaa1111",
      "-A RAKAZO-GOVERNED -i rakazo-cbbb2222 -j RKZ-bbb2222",
      "-A RAKAZO-GOVERNED -i rakazo-c+ -j DROP",
    ]);
    // Only replies to connections opened toward a computer pass without a grant.
    expect(rules[0]).toContain("--ctdir REPLY -j RETURN");
    // Reaching the host itself goes through the same chains.
    const input = governedBaseRules(["RKZ-aaa1111"])
      .split("\n")
      .filter((line) => line.startsWith("-A RAKAZO-GOVERNED-IN "));
    expect(input.slice(-2)).toEqual([
      "-A RAKAZO-GOVERNED-IN -i rakazo-caaa1111 -j RKZ-aaa1111",
      "-A RAKAZO-GOVERNED-IN -i rakazo-c+ -j DROP",
    ]);
  });

  it("reads computer chains from iptables -S", () => {
    expect(
      listedComputerChains("-P INPUT ACCEPT\n-N RKZ-abc1234\n-N DOCKER-USER\n-N RKZ-ffff000\n"),
    ).toEqual(["RKZ-abc1234", "RKZ-ffff000"]);
  });

  it("refuses grant ids that could break out of the rule comment", () => {
    expect(
      EgressPolicySchema.safeParse({
        grants: [{ id: 'x" -j ACCEPT', expiresAt: later, destinations: [{ host: "1.2.3.4" }] }],
      }).success,
    ).toBe(false);
  });
});
