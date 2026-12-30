import { describe, expect, it } from "vitest";
import { isGraphicalComputerAllowed, isLoopbackBindAddress } from "./graphical-capability.js";

describe("graphical capability helpers", () => {
  it("excludes desktop computers even when the provider reports graphical support", () => {
    expect(isGraphicalComputerAllowed({ computerKind: "desktop", providerGraphical: true })).toBe(
      false,
    );
    expect(
      isGraphicalComputerAllowed({ computerKind: "host_linux", providerGraphical: true }),
    ).toBe(true);
    expect(isGraphicalComputerAllowed({ computerKind: "docker", providerGraphical: false })).toBe(
      false,
    );
    expect(isGraphicalComputerAllowed({ computerKind: null, providerGraphical: true })).toBe(true);
  });

  it("allows only loopback bind addresses for host-native screen gateways", () => {
    expect(isLoopbackBindAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackBindAddress("localhost")).toBe(true);
    expect(isLoopbackBindAddress("::1")).toBe(true);
    expect(isLoopbackBindAddress("0.0.0.0")).toBe(false);
    expect(isLoopbackBindAddress(undefined)).toBe(false);
  });
});
