/**
 * Side panel lab: the panel reads the bot's tabs every few seconds. That read must never claim,
 * set up or start a screen, so it cannot evict another bot's screen or run the setup script.
 */
import type { AdapterContext, ComputerRef } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { LinuxDesktop } from "./linux-desktop.js";

const context = {
  operationId: "test",
  traceId: "test",
  spaceId: "workspace-1",
  userId: "user-1",
  botId: "bot-1",
  screenLeaseId: "panel:3",
  signal: new AbortController().signal,
} as AdapterContext;

const computer = {
  id: "sandbox-1",
  botId: "team-workspace-1",
  kind: "e2b",
  providerRef: "sandbox-1",
} as ComputerRef;

const tabs = { ok: true, available: true, tabs: [], window: null, screen: null };

function desktop(assigned: boolean) {
  const commands: string[] = [];
  const withInput: string[] = [];
  const host = {
    environment: async () => ({
      homeDir: "/home/rakazo",
      workspaceDir: "/home/rakazo",
      browserProfilesDir: "/home/rakazo/.browser-profiles",
      displayStart: 1,
    }),
    run: async (_computer: ComputerRef, command: string) => {
      commands.push(command);
      if (command.includes("RAKAZO_DESKTOP="))
        return { code: 0, stdout: "RAKAZO_DESKTOP=0:view\n" };
      if (command.includes("RAKAZO_DESKTOP_INDEX="))
        return { code: 0, stdout: assigned ? "RAKAZO_DESKTOP_INDEX=2\n" : "" };
      return { code: 0, stdout: "" };
    },
    runWithInput: async (_computer: ComputerRef, command: string) => {
      withInput.push(command);
      return { code: 0, stdout: JSON.stringify(tabs) };
    },
    screenUrl: async () => "http://screen.example",
  };
  return { desktop: new LinuxDesktop(host as never), commands, withInput };
}

describe("LinuxDesktop tabs read", () => {
  it("reads the screen already up, never setting one up", async () => {
    const { desktop: d, commands, withInput } = desktop(true);
    expect(await d.pageBrowser(computer, { command: "tabs" }, context)).toEqual(tabs);
    expect(commands.some((command) => command.includes("RAKAZO_DESKTOP="))).toBe(false);
    expect(commands.every((command) => !command.includes("flock"))).toBe(true);
    // The assigned display, and no fence: a read changes nothing a run relies on.
    expect(withInput[0]).toContain("DISPLAY=:3");
    expect(withInput[0]).not.toContain("panel:3");
  });

  it("answers no browser when no screen is up, without starting one", async () => {
    const { desktop: d, commands, withInput } = desktop(false);
    expect(await d.pageBrowser(computer, { command: "tabs" }, context)).toMatchObject({
      ok: true,
      available: false,
    });
    expect(commands.some((command) => command.includes("RAKAZO_DESKTOP="))).toBe(false);
    expect(withInput).toHaveLength(0);
  });

  it("other page browser commands still set the screen up as before", async () => {
    const { desktop: d, commands } = desktop(true);
    await d.pageBrowser(computer, { command: "snapshot" } as never, context);
    expect(commands.some((command) => command.includes("RAKAZO_DESKTOP="))).toBe(true);
  });
});
