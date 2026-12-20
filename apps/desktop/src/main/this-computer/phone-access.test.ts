import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildPhoneAccessState,
  DEFAULT_PHONE_ACCESS,
  detectLanIpv4,
  mergeCommaList,
  parsePhoneAccessConfig,
  phoneAccessStackEnv,
  readPhoneAccessConfig,
  writePhoneAccessConfig,
} from "./phone-access.js";

describe("desktop phone access config", () => {
  it("defaults to loopback-only off mode and persists valid configs privately", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-phone-access-"));
    try {
      expect(await readPhoneAccessConfig(dir)).toEqual(DEFAULT_PHONE_ACCESS);

      await writePhoneAccessConfig(dir, { mode: "lan" });
      expect(await readPhoneAccessConfig(dir)).toEqual({ mode: "lan" });

      await writePhoneAccessConfig(dir, {
        mode: "https",
        origin: "https://mac-mini.tail1234.ts.net",
      });
      expect(await readPhoneAccessConfig(dir)).toEqual({
        mode: "https",
        origin: "https://mac-mini.tail1234.ts.net",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-HTTPS origins for away-from-home mode", () => {
    expect(
      parsePhoneAccessConfig({ mode: "https", origin: "http://192.168.1.20:45173" }),
    ).toBeNull();
    expect(
      parsePhoneAccessConfig({ mode: "https", origin: "https://example.com/path" }),
    ).toBeNull();
    expect(parsePhoneAccessConfig({ mode: "unknown" })).toBeNull();
  });

  it("keeps bind loopback for off and https, and binds 0.0.0.0 only for lan", () => {
    expect(phoneAccessStackEnv({ mode: "off" }, "http://127.0.0.1:45173", "192.168.1.20")).toEqual({
      webBind: "127.0.0.1",
      extraAuthOrigins: [],
      allowedHosts: [],
      pairingEnabled: false,
    });

    expect(phoneAccessStackEnv({ mode: "lan" }, "http://127.0.0.1:45173", "192.168.1.20")).toEqual({
      webBind: "0.0.0.0",
      extraAuthOrigins: ["http://192.168.1.20:45173"],
      allowedHosts: [],
      pairingEnabled: true,
    });

    // Without a detected private LAN IP, LAN mode stays loopback-only.
    expect(phoneAccessStackEnv({ mode: "lan" }, "http://127.0.0.1:45173", null)).toEqual({
      webBind: "127.0.0.1",
      extraAuthOrigins: [],
      allowedHosts: [],
      pairingEnabled: false,
    });

    expect(
      phoneAccessStackEnv(
        { mode: "https", origin: "https://mac-mini.tail1234.ts.net" },
        "http://127.0.0.1:45173",
        "192.168.1.20",
      ),
    ).toEqual({
      webBind: "127.0.0.1",
      extraAuthOrigins: ["https://mac-mini.tail1234.ts.net"],
      allowedHosts: ["mac-mini.tail1234.ts.net"],
      pairingEnabled: true,
    });
  });

  it("detects RFC1918 LAN IPv4 while ignoring loopback, link-local, virtual bridges, and Tailscale CGNAT", () => {
    expect(
      detectLanIpv4({
        lo0: [{ address: "127.0.0.1", family: "IPv4", internal: true } as never],
        docker0: [{ address: "172.17.0.1", family: "IPv4", internal: false } as never],
        "br-abc123": [{ address: "172.18.0.1", family: "IPv4", internal: false } as never],
        utun4: [{ address: "100.88.1.2", family: "IPv4", internal: false } as never],
        awdl0: [{ address: "169.254.10.2", family: "IPv4", internal: false } as never],
        en0: [{ address: "192.168.1.42", family: "IPv4", internal: false } as never],
      }),
    ).toBe("192.168.1.42");
  });

  it.each(["enp3s0", "ens33", "eno1"])("prefers %s over a fallback USB interface", (name) => {
    const fallback = [{ address: "10.0.0.2", family: "IPv4", internal: false } as never];
    const wired = [{ address: "192.168.1.42", family: "IPv4", internal: false } as never];
    expect(detectLanIpv4({ usb0: fallback, [name]: wired })).toBe("192.168.1.42");
    expect(detectLanIpv4({ [name]: wired, usb0: fallback })).toBe("192.168.1.42");
  });

  it("builds state accurately for each mode and merges comma lists", () => {
    expect(
      buildPhoneAccessState({
        config: { mode: "off" },
        localWebUrl: "http://127.0.0.1:45173",
        lanIp: "192.168.1.42",
      }),
    ).toEqual({
      mode: "off",
      reachableOrigin: null,
      lanOrigin: "http://192.168.1.42:45173",
      httpsOrigin: null,
      localPort: 45173,
    });

    expect(mergeCommaList("a.example, b.example", ["b.example", "c.example"])).toBe(
      "a.example,b.example,c.example",
    );
  });
});
