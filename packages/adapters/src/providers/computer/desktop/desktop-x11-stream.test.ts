import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  connectDesktopScreenStream,
  DESKTOP_SCREEN_TARGETS_ENV,
  desktopScreenStream,
  setDesktopScreenStreamControl,
} from "./desktop-x11-stream.js";

describe("desktop-x11-stream", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns undefined when RAKAZO_DESKTOP_SCREEN_TARGETS is unset and parses valid ports", () => {
    expect(desktopScreenStream({})).toBeUndefined();
    expect(
      desktopScreenStream({
        [DESKTOP_SCREEN_TARGETS_ENV]: "/tmp/targets",
        RAKAZO_DESKTOP_SCREEN_WEB_PORT: "7001",
        RAKAZO_DESKTOP_SCREEN_VIEW_PORT: "bad",
        RAKAZO_DESKTOP_SCREEN_CONTROL_PORT: "7002",
      }),
    ).toEqual({
      targets: "/tmp/targets",
      webPort: 7001,
      viewPort: 5931,
      controlPort: 7002,
    });
  });

  it("publishes view and control tokens into the targets directory and revokes control on release", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-x11-stream-"));
    dirs.push(dir);
    const stream = desktopScreenStream({ [DESKTOP_SCREEN_TARGETS_ENV]: dir })!;

    const viewSession = await connectDesktopScreenStream(stream, {
      view: "stream",
      interactive: false,
    });
    expect(viewSession.mimeType).toBe("text/html");
    expect(viewSession.url).toContain("http://127.0.0.1:6081/embed.html");
    const viewLine = (await readFile(path.join(dir, "view"), "utf8")).trim();
    expect(viewLine).toMatch(/^[A-Za-z0-9_-]+: 127\.0\.0\.1:5931$/);

    const controlSession = await connectDesktopScreenStream(stream, {
      view: "stream",
      interactive: true,
      controlToken: "ctrl-token-1",
    });
    expect(controlSession.url).toContain("ctrl-token-1");
    expect((await readFile(path.join(dir, "control"), "utf8")).trim()).toBe(
      "ctrl-token-1: 127.0.0.1:5932",
    );

    await setDesktopScreenStreamControl(stream, false);
    expect(await readFile(path.join(dir, "control"), "utf8")).toBe("");
  });
});
