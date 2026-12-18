import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EGRESS_PROBE_BRIDGE } from "./egress-probe.js";

// Each probe container exits with the next queued status: 3 means the host answered (rules
// missing), 5 that no DNS server answered, 0 that every connection was blocked and DNS worked.
// An Error makes creating the container fail.
const probe = vi.hoisted(() => {
  process.env.SANDBOX_COMPUTER_EGRESS = "auto";
  return { results: [] as (number | Error)[], runs: 0 };
});

vi.mock("dockerode", () => ({
  default: class {
    getImage() {
      return { inspect: async () => ({ Id: "computer" }) };
    }
    async createNetwork() {
      return {};
    }
    getNetwork() {
      return {
        inspect: async () => ({
          Options: { "com.docker.network.bridge.name": EGRESS_PROBE_BRIDGE },
          IPAM: { Config: [{ Gateway: "172.30.0.1" }] },
        }),
        remove: async () => undefined,
      };
    }
    async createContainer() {
      probe.runs += 1;
      const result = probe.results.shift();
      if (result instanceof Error) throw result;
      return {
        start: async () => undefined,
        wait: async () => ({ StatusCode: result }),
        remove: async () => undefined,
      };
    }
  },
}));

async function freshEgress(...results: (number | Error)[]) {
  probe.results = results;
  probe.runs = 0;
  vi.resetModules();
  return import("./egress.js");
}

describe("auto computer egress", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("checks missing rules again later, so rules restored after a reboot take effect", async () => {
    const egress = await freshEgress(3, 0);

    await egress.ensureComputerEgress();
    expect(egress.computerEgressMode).toBe("open");

    await egress.ensureComputerEgress();
    expect(probe.runs).toBe(1);

    vi.advanceTimersByTime(60_000);
    await egress.ensureComputerEgress();
    expect(probe.runs).toBe(2);
    expect(egress.computerEgressMode).toBe("restricted");
  });

  it("keeps the open fallback when a re-check cannot finish", async () => {
    const egress = await freshEgress(3, new Error("docker unavailable"), 0);

    await egress.ensureComputerEgress();
    vi.advanceTimersByTime(60_000);
    await expect(egress.ensureComputerEgress()).resolves.toBeUndefined();
    expect(egress.computerEgressMode).toBe("open");

    vi.advanceTimersByTime(60_000);
    await egress.ensureComputerEgress();
    expect(egress.computerEgressMode).toBe("restricted");
  });

  it("fails the start when a re-check finds the rules but no DNS server answering", async () => {
    const egress = await freshEgress(3, 5, new Error("docker unavailable"), 0);

    await egress.ensureComputerEgress();
    vi.advanceTimersByTime(60_000);
    await expect(egress.ensureComputerEgress()).rejects.toThrow("SANDBOX_COMPUTER_DNS");
    // The rules were found, so a check that cannot finish no longer falls back to open.
    await expect(egress.ensureComputerEgress()).rejects.toThrow("docker unavailable");

    await egress.ensureComputerEgress();
    expect(egress.computerEgressMode).toBe("restricted");
  });
});
