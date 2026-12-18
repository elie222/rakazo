import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { runMacHelper } from "./mac-helper.js";

function fakeHelper(output: string, code: number | null = 0) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
  let input = "";
  child.stdin.on("data", (chunk: Buffer) => {
    input += chunk.toString();
  });
  child.stdin.on("finish", () => {
    child.stdout.end(output);
    child.stdout.on("end", () => child.emit("close", code));
  });
  return { child: child as unknown as ChildProcessWithoutNullStreams, input: () => input };
}

describe("runMacHelper", () => {
  it("writes JSON to stdin and reads the answer", async () => {
    const { child, input } = fakeHelper('{"ok":"event-1"}\n');
    expect(
      await runMacHelper(() => child, "calendar", "create-event", { title: "x" }, vi.fn()),
    ).toEqual({
      ok: true,
      data: "event-1",
    });
    expect(JSON.parse(input())).toEqual({ title: "x" });
  });

  it("stops a waiting permission helper when its chat closes", async () => {
    const { child } = fakeHelper('{"ok":true}');
    const controller = new AbortController();
    const result = runMacHelper(() => child, "contacts", "access", {}, vi.fn(), controller.signal);
    controller.abort();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(await result).toEqual({ ok: false, error: "failed" });
  });

  it("reads a crash or a timeout as a failure, even after a partial answer", async () => {
    const { child } = fakeHelper('{"ok":"event-1"}\n', null);
    expect(await runMacHelper(() => child, "calendar", "create-event", {}, vi.fn())).toEqual({
      ok: false,
      error: "failed",
    });
  });

  it("reports a helper that will not start", async () => {
    const report = vi.fn();
    const missing = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    expect(
      await runMacHelper(
        () => {
          throw missing;
        },
        "calendar",
        "calendars",
        {},
        report,
      ),
    ).toEqual({ ok: false, error: "failed" });
    expect(report).toHaveBeenCalledWith(missing);
  });
});
