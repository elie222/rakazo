import { describe, expect, it } from "vitest";
import { isAllowedRemoteProxyPeer, normalizeRemoteProxyIp } from "./remote-proxy-allowlist.js";

describe("remote proxy allowlist helpers", () => {
  it("normalizes valid IPv4/IPv6 proxy addresses and rejects wildcards or hostnames", () => {
    expect(normalizeRemoteProxyIp(" 192.168.1.50 ")).toBe("192.168.1.50");
    expect(normalizeRemoteProxyIp("::ffff:192.168.1.50")).toBe("192.168.1.50");
    expect(normalizeRemoteProxyIp("fd00::10")).toBe("fd00::10");
    expect(normalizeRemoteProxyIp("0.0.0.0")).toBeNull();
    expect(normalizeRemoteProxyIp("::")).toBeNull();
    expect(normalizeRemoteProxyIp("999.1.1.1")).toBeNull();
    expect(normalizeRemoteProxyIp("proxy.local")).toBeNull();
    expect(normalizeRemoteProxyIp("")).toBeNull();
  });

  it("matches incoming peers strictly including IPv4-mapped IPv6 sockets", () => {
    expect(
      isAllowedRemoteProxyPeer({
        remoteAddress: "::ffff:192.168.1.50",
        allowedProxyIp: "192.168.1.50",
      }),
    ).toBe(true);
    expect(
      isAllowedRemoteProxyPeer({
        remoteAddress: "192.168.1.51",
        allowedProxyIp: "192.168.1.50",
      }),
    ).toBe(false);
    expect(
      isAllowedRemoteProxyPeer({
        remoteAddress: "192.168.1.50",
        allowedProxyIp: "0.0.0.0",
      }),
    ).toBe(false);
  });
});
