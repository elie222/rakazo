import { describe, expect, it } from "vitest";
import { parseEgressDestination } from "./computer-egress.js";

describe("parseEgressDestination", () => {
  it("reads a host with no, one or several ports", () => {
    expect(parseEgressDestination("api.example.com")).toEqual({ host: "api.example.com" });
    expect(parseEgressDestination("203.0.113.5:443")).toEqual({
      host: "203.0.113.5",
      ports: [443],
    });
    expect(parseEgressDestination("10.0.0.0/8:22,80")).toEqual({
      host: "10.0.0.0/8",
      ports: [22, 80],
    });
  });

  it("refuses what the host could not enforce", () => {
    for (const value of ["", "2001:db8::1", "10.0.0.0/33", "host:0", "host:70000", "-bad.example"])
      expect(() => parseEgressDestination(value), value).toThrow(/Destinations are/);
  });
});
