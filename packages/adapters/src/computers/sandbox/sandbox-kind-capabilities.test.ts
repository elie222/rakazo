import type { SandboxKindCapabilities } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import type { KnownSandboxKind } from "./sandbox-kind-capabilities.js";
import {
  isKnownSandboxKind,
  knownSandboxKinds,
  sandboxKindCapabilities,
  sandboxKindsWhere,
} from "./sandbox-kind-capabilities.js";

const DEFAULT_SCREEN = { width: 1280, height: 800 };
const LARGE_SCREEN = { width: 1920, height: 1080 };

type Row = [
  terminal: boolean,
  inPlaceUpdate: boolean,
  nativeShell: boolean,
  runsOnUserMachine: boolean,
  screen: { width: number; height: number },
  serverHomeMount: SandboxKindCapabilities["serverHomeMount"],
  serverOwnsStoredTeamHome: boolean,
  storedHomeIsBackup: boolean,
  forceRestart: boolean,
  readStoppedFiles?: true,
  sizedUsage?: true,
  maxFileBytes?: number,
  browserVmMemory?: true,
];

// What the per-kind id lists in shared code answered before providers declared these themselves,
// except boxd and railway: those lists had left out their terminal and stored team home.
const EXPECTED: Record<KnownSandboxKind, Row> = {
  none: [false, false, false, false, DEFAULT_SCREEN, "never", false, false, false],
  docker: [true, true, false, false, DEFAULT_SCREEN, "always", false, true, true],
  e2b: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, false],
  novita: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, false],
  daytona: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, true],
  createos: [false, true, false, false, DEFAULT_SCREEN, "never", true, false, false],
  boat: [
    true,
    true,
    false,
    false,
    LARGE_SCREEN,
    "never",
    true,
    false,
    true,
    true,
    true,
    undefined,
    true,
  ],
  boxd: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, false],
  instabox: [
    true,
    true,
    false,
    false,
    DEFAULT_SCREEN,
    "never",
    true,
    false,
    false,
    undefined,
    true,
  ],
  railway: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, true],
  digitalocean: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, false],
  kubernetes: [true, true, false, false, DEFAULT_SCREEN, "optional", true, false, true],
  incus: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, true],
  exe: [true, true, false, false, DEFAULT_SCREEN, "never", true, false, true],
  "local-vm": [true, true, false, false, DEFAULT_SCREEN, "never", true, false, true],
  wuying: [false, false, true, false, DEFAULT_SCREEN, "never", false, true, false],
  desktop: [
    false,
    false,
    true,
    true,
    DEFAULT_SCREEN,
    "never",
    false,
    true,
    false,
    undefined,
    undefined,
    8 * 1024 * 1024,
  ],
  fake: [true, true, false, false, DEFAULT_SCREEN, "never", false, false, true],
};
const OPTIONAL_BROWSERS: KnownSandboxKind[] = [
  "boat",
  "boxd",
  "daytona",
  "digitalocean",
  "docker",
  "e2b",
  "exe",
  "incus",
  "instabox",
  "kubernetes",
  "local-vm",
  "novita",
  "railway",
];
const OFFERS_HOST_COMPUTER: string[] = ["docker", "local-vm"];
const IN_GUEST_REMOTE_DISK: string[] = [
  "boat",
  "boxd",
  "createos",
  "daytona",
  "e2b",
  "instabox",
  "novita",
];
const UNAVAILABLE: string[] = ["none"];
const DEV_SANDBOXES: string[] = ["boat", "fake"];
const UNDECLARED: Row = [false, true, false, false, DEFAULT_SCREEN, "never", false, false, false];

function capabilities([
  terminal,
  inPlaceUpdate,
  nativeShell,
  runsOnUserMachine,
  screen,
  serverHomeMount,
  serverOwnsStoredTeamHome,
  storedHomeIsBackup,
  forceRestart,
  readStoppedFiles,
  sizedUsage,
  maxFileBytes,
  browserVmMemory,
]: Row): SandboxKindCapabilities {
  return {
    terminal,
    inPlaceUpdate,
    nativeShell,
    runsOnUserMachine,
    screen,
    serverHomeMount,
    serverOwnsStoredTeamHome,
    storedHomeIsBackup,
    forceRestart,
    ...(readStoppedFiles ? { readStoppedFiles } : {}),
    ...(sizedUsage ? { sizedUsage } : {}),
    ...(maxFileBytes ? { maxFileBytes } : {}),
    ...(browserVmMemory ? { browserVmMemory } : {}),
  };
}

describe("sandbox kind capabilities", () => {
  it("declares every kind and no other", () => {
    expect([...knownSandboxKinds].sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it.each(knownSandboxKinds)("%s declares the pinned values", (kind) => {
    expect(sandboxKindCapabilities(kind)).toEqual({
      ...capabilities(EXPECTED[kind]),
      ...(OPTIONAL_BROWSERS.includes(kind)
        ? { browsers: [{ id: "camouwolf", name: "Camouwolf", experimental: true }] }
        : {}),
      ...(OFFERS_HOST_COMPUTER.includes(kind) ? { offersHostComputer: true } : {}),
      ...(IN_GUEST_REMOTE_DISK.includes(kind) ? { remoteDiskMount: "in-guest" as const } : {}),
      ...(UNAVAILABLE.includes(kind) ? { unavailable: true } : {}),
      ...(DEV_SANDBOXES.includes(kind) ? { devSandboxes: true } : {}),
    });
  });

  it.each(["unknown", "", null, undefined])("reads undeclared kind %j as before", (kind) => {
    expect(sandboxKindCapabilities(kind)).toEqual(capabilities(UNDECLARED));
  });

  it("knows its own kinds and no other", () => {
    expect(isKnownSandboxKind("fake")).toBe(true);
    for (const kind of ["unknown", "", "toString", "__proto__", null, undefined])
      expect(isKnownSandboxKind(kind)).toBe(false);
  });

  it("lists the kinds with a capability", () => {
    expect(sandboxKindsWhere((entry) => entry.storedHomeIsBackup).sort()).toEqual([
      "desktop",
      "docker",
      "wuying",
    ]);
    expect(sandboxKindsWhere((entry) => entry.runsOnUserMachine)).toEqual(["desktop"]);
    expect(sandboxKindsWhere((entry) => entry.offersHostComputer === true).sort()).toEqual(
      OFFERS_HOST_COMPUTER,
    );
    expect(sandboxKindsWhere((entry) => entry.remoteDiskMount === "in-guest").sort()).toEqual(
      IN_GUEST_REMOTE_DISK,
    );
    expect(sandboxKindsWhere((entry) => entry.unavailable === true)).toEqual(UNAVAILABLE);
  });

  it("lists the kinds that cannot force-restart a running guest", () => {
    const expected = (Object.keys(EXPECTED) as KnownSandboxKind[])
      .filter((kind) => !capabilities(EXPECTED[kind]).forceRestart)
      .sort();
    expect(sandboxKindsWhere((entry) => !entry.forceRestart).sort()).toEqual(expected);
  });
});
