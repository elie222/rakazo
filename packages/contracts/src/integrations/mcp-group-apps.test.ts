import { describe, expect, it } from "vitest";
import type { McpServerGroup } from "./mcp.js";
import {
  mcpGroupAdding,
  mcpGroupConnectServers,
  pickedMcpGroupApps,
  toggleMcpGroupApp,
} from "./mcp.js";

const group = (connected: string[]): Pick<McpServerGroup, "servers"> => ({
  servers: ["Gmail", "Drive", "Sheets"].map((name) => ({
    name,
    connected: connected.includes(name),
  })),
});

describe("pickedMcpGroupApps", () => {
  it("picks every app before any is connected", () => {
    expect(pickedMcpGroupApps(group([]), undefined)).toEqual(["Gmail", "Drive", "Sheets"]);
  });

  it("picks only the connected apps once some are, so skipped ones are not added again", () => {
    expect(pickedMcpGroupApps(group(["Sheets"]), undefined)).toEqual(["Sheets"]);
  });

  it("follows what the person ticked", () => {
    expect(pickedMcpGroupApps(group([]), ["Sheets"])).toEqual(["Sheets"]);
    expect(pickedMcpGroupApps(group([]), [])).toEqual([]);
  });

  it("reads a list without connected flags as nothing connected", () => {
    expect(pickedMcpGroupApps({ servers: [{ name: "Gmail" }] }, undefined)).toEqual(["Gmail"]);
  });
});

describe("mcpGroupConnectServers", () => {
  it("sends no list when every app is picked, so the default stays every app", () => {
    expect(mcpGroupConnectServers(group([]), ["Sheets", "Gmail", "Drive"])).toBeUndefined();
  });

  it("names the picked apps otherwise", () => {
    expect(mcpGroupConnectServers(group([]), ["Sheets"])).toEqual(["Sheets"]);
  });
});

describe("toggleMcpGroupApp", () => {
  it("keeps ticked apps in group order and drops an unticked one", () => {
    const apps = group([]);
    expect(toggleMcpGroupApp(apps, ["Sheets"], "Gmail", true)).toEqual(["Gmail", "Sheets"]);
    expect(toggleMcpGroupApp(apps, ["Gmail", "Sheets"], "Gmail", false)).toEqual(["Sheets"]);
  });
});

describe("mcpGroupAdding", () => {
  it("is true when a picked app is not connected yet", () => {
    expect(mcpGroupAdding(group(["Sheets"]), ["Sheets", "Drive"])).toBe(true);
    expect(mcpGroupAdding(group(["Sheets"]), ["Sheets"])).toBe(false);
  });
});
