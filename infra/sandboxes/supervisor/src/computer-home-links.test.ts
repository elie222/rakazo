import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveComputerHomeLinks } from "./computer-home-links.js";
import { containerCreateOptions } from "./computer-spec.js";

describe("computer home links", () => {
  it("parses computer home links, with none when unset", () => {
    expect(resolveComputerHomeLinks(undefined)).toBeUndefined();
    expect(resolveComputerHomeLinks(" , ")).toBeUndefined();
    expect(resolveComputerHomeLinks("Team docs=/mnt/team-docs, Shared = /mnt/shared")).toBe(
      "Team docs=/mnt/team-docs,Shared=/mnt/shared",
    );
    for (const value of [
      "=/mnt/docs",
      "..=/mnt/docs",
      "a/b=/mnt/docs",
      "docs",
      "docs=mnt/docs",
      "docs=/mnt/a,docs=/mnt/b",
      "docs=/mnt/a\nb",
    ])
      expect(() => resolveComputerHomeLinks(value)).toThrow(/SANDBOX_COMPUTER_HOME_LINKS/);
  });

  it("hands computers their home links only when configured", () => {
    const base = {
      name: "rakazo-bot-x",
      image: "img",
      botId: "x",
      spaceId: "s",
      homePath: "/data/x",
    };
    const links = "Shared=/mnt/shared";
    expect(
      containerCreateOptions(base).Env.some((entry) =>
        entry.startsWith("RAKAZO_COMPUTER_HOME_LINKS="),
      ),
    ).toBe(false);
    expect(containerCreateOptions({ ...base, homeLinks: links }).Env).toContain(
      `RAKAZO_COMPUTER_HOME_LINKS=${links}`,
    );
  });

  it.skipIf(process.platform === "win32")(
    "links the configured folders into the home without replacing what is there",
    () => {
      const start = readFileSync(
        path.resolve(import.meta.dirname, "../../computer/start.sh"),
        "utf8",
      );
      const block = start.match(/IFS=',' read -r -a home_links[\s\S]*?\ndone\n/)?.[0];
      expect(block).toBeDefined();
      const home = mkdtempSync(path.join(tmpdir(), "rakazo-home-links-"));
      try {
        mkdirSync(path.join(home, "Kept"));
        symlinkSync("/mnt/old", path.join(home, "Moved"));
        const result = spawnSync("bash", ["-c", `set -u\n${block}`], {
          cwd: home,
          encoding: "utf8",
          env: {
            PATH: process.env.PATH,
            RAKAZO_COMPUTER_HOME_LINKS:
              "Team docs=/mnt/team-docs,Kept=/mnt/kept,Moved=/mnt/new,-dash=/mnt/dash",
          },
          timeout: 5_000,
        });
        expect(result.status, result.stderr).toBe(0);
        expect(readlinkSync(path.join(home, "Team docs"))).toBe("/mnt/team-docs");
        expect(lstatSync(path.join(home, "Kept")).isDirectory()).toBe(true);
        expect(readlinkSync(path.join(home, "Moved"))).toBe("/mnt/new");
        expect(readlinkSync(path.join(home, "-dash"))).toBe("/mnt/dash");
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});
