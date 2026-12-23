import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  createLineHelper,
  helperBackend,
  layoutScale,
  linuxBackend,
  scaled,
} from "./point-backend.js";

function fakeHelper(answer: (request: Record<string, unknown>) => Record<string, unknown> | null) {
  const started: FakeChild[] = [];
  const helper = createLineHelper(() => {
    const child = new FakeChild(answer);
    started.push(child);
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  return { helper, started };
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  killed = false;
  requests: Record<string, unknown>[] = [];
  constructor(answer: (request: Record<string, unknown>) => Record<string, unknown> | null) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const request = JSON.parse(line) as Record<string, unknown>;
        this.requests.push(request);
        const reply = answer(request);
        if (reply) this.stdout.write(`${JSON.stringify({ ...reply, id: request.id })}\n`);
      }
    });
  }
  crash() {
    this.exitCode = 1;
    this.emit("exit", 1);
  }
  kill() {
    this.killed = true;
    return true;
  }
}

describe("native helper line protocol", () => {
  it("signals takeover even after the last control reply was delivered", async () => {
    const child = new FakeChild(() => ({ status: "ok" }));
    const stopped = vi.fn();
    const helper = createLineHelper(
      () => child as unknown as ChildProcessWithoutNullStreams,
      stopped,
    );
    await helper.request({ op: "control", step: "commit" }, new AbortController().signal);
    child.stdout.write('{"id":0,"status":"takeover"}\n');
    expect(stopped).toHaveBeenCalledOnce();
    expect(child.killed).toBe(true);
  });
  it("ignores a stopped helper's late exit while its replacement is working", async () => {
    const { helper, started } = fakeHelper(() => null);
    const signal = new AbortController().signal;
    const old = helper.request({}, signal);
    helper.stop();
    await expect(old).rejects.toThrow();
    const next = helper.request({}, signal);
    started[0]!.crash();
    started[1]!.stdout.write('{"id":2,"status":"ok"}\n');
    await expect(next).resolves.toMatchObject({ status: "ok" });
  });

  it("preserves a multibyte label across stdout chunks", async () => {
    const { helper, started } = fakeHelper(() => null);
    const pending = helper.request({}, new AbortController().signal);
    const line = Buffer.from('{"id":1,"name":"€"}\n');
    const split = line.indexOf("€") + 1;
    started[0]!.stdout.write(line.subarray(0, split));
    started[0]!.stdout.write(line.subarray(split));
    await expect(pending).resolves.toMatchObject({ name: "€" });
  });

  it("stops an interrupted field write before another app can use the helper", async () => {
    const { helper, started } = fakeHelper(() => null);
    const controller = new AbortController();
    const pending = helperBackend(helper, null).fill!(
      42,
      8,
      "Supplier",
      "Birch",
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(started[0]?.killed).toBe(true);
  });

  it("keeps the helper when an aborted request answers late, and kills one that stays stuck", async () => {
    vi.useFakeTimers();
    const { helper, started } = fakeHelper((request) =>
      request.op === "slow" ? null : { status: "ok" },
    );
    const ask = (op: string, signal = new AbortController().signal) =>
      helper.request({ op }, signal);
    const first = new AbortController();
    const late = ask("slow", first.signal);
    first.abort();
    await expect(late).rejects.toThrow("aborted");
    started[0]!.stdout.write('{"id":1,"status":"ok"}\n');
    vi.advanceTimersByTime(1_000);
    await expect(ask("hit")).resolves.toMatchObject({ status: "ok" });
    expect(started).toHaveLength(1);

    const second = new AbortController();
    const stuck = ask("slow", second.signal);
    second.abort();
    await expect(stuck).rejects.toThrow("aborted");
    expect(started[0]!.killed).toBe(false);
    vi.advanceTimersByTime(1_000);
    expect(started[0]!.killed).toBe(true);
    const pending = ask("slow");
    started[1]!.crash();
    await expect(pending).rejects.toThrow("stopped");
    await expect(ask("hit")).resolves.toMatchObject({ status: "ok" });
    expect(started).toHaveLength(3);
    vi.useRealTimers();
  });
});

describe("helper backend scaling", () => {
  it("asks in device pixels and returns frames in global logical pixels", async () => {
    const scale = scaled(1.5);
    const { helper, started } = fakeHelper(() => ({
      status: "ok",
      window: {
        pid: 9,
        appId: "excel.exe",
        app: "Excel",
        frame: { x: -300, y: 0, width: 1500, height: 900 },
      },
      chain: [
        { role: "DataItem", value: "42", frame: { x: -150, y: 300, width: 150, height: 30 } },
      ],
    }));
    const backend = helperBackend(helper, scale);
    const hit = await backend.hit({ x: -67, y: 207 }, new AbortController().signal);
    expect(started[0]!.requests[0]).toMatchObject({ op: "hit", x: -100, y: 311 });
    expect(hit.window?.frame).toEqual({ x: -200, y: 0, width: 1000, height: 600 });
    expect(hit.chain?.[0]?.frame).toEqual({ x: -100, y: 200, width: 100, height: 20 });
  });

  it("hit-tests a Hyprland monitor whose display bounds differ from its layout pixels", async () => {
    const monitors = [
      { x: 0, y: 0, width: 2560, height: 1440, scale: 1, transform: 0 },
      { x: 2560, y: 0, width: 2880, height: 1800, scale: 1.5, transform: 0 },
    ];
    const display = (
      id: number,
      bounds: { x: number; y: number; width: number; height: number },
    ) => ({
      id,
      bounds,
      workArea: bounds,
      scaleFactor: 1,
    });
    const space = layoutScale(
      [
        display(1, { x: 0, y: 0, width: 2560, height: 1440 }),
        display(2, { x: 2560, y: 0, width: 2880, height: 1800 }),
      ],
      monitors,
    );
    const { helper, started } = fakeHelper(() => ({
      status: "ok",
      window: {
        pid: 9,
        appId: "mail",
        app: "Mail",
        frame: { x: 2660, y: 100, width: 800, height: 600 },
      },
      chain: [{ role: "row", name: "Lunch", frame: { x: 2660, y: 300, width: 400, height: 20 } }],
    }));
    const hit = await helperBackend(helper, space).hit(
      { x: 2710, y: 450 },
      new AbortController().signal,
    );
    expect(started[0]!.requests[0]).toMatchObject({ x: 2660, y: 300 });
    expect(hit.window?.frame).toEqual({ x: 2710, y: 150, width: 1200, height: 900 });
    expect(hit.chain?.[0]?.frame).toEqual({ x: 2710, y: 450, width: 600, height: 30 });
    const spanning = { x: 2000, y: 100, width: 1200, height: 600 };
    expect(space.fromDeviceRect(spanning, { x: 2110, y: 305 })).toEqual(spanning);
    expect(space.fromDeviceRect(spanning, { x: 2660, y: 300 })).toMatchObject({ x: 1720 });
    expect(space.toDeviceRect({ x: 0, y: 0, width: 100, height: 100 })).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 100,
    });
  });

  it("rejects an application reply for a different process", async () => {
    const { helper } = fakeHelper(() => ({ status: "ok", pid: 9, appId: "mail", app: "Mail" }));
    const backend = helperBackend(helper, null);
    const signal = new AbortController().signal;
    expect(await backend.application!(8, signal)).toBeUndefined();
    expect(await backend.application!(9, signal)).toEqual({ appId: "mail", name: "Mail" });
  });

  it("keeps the geometry and the protected mark of each covered window", async () => {
    const rect = { x: 0, y: 0, width: 50, height: 40 };
    const reply = { pid: 1, appId: "mail", title: "Inbox", frame: rect, protected: true };
    const { helper } = fakeHelper(() => ({ status: "ok", windows: [reply] }));
    expect(await helperBackend(helper, null).windowsIn(rect, new AbortController().signal)).toEqual(
      [{ ...reply, app: "" }],
    );
  });

  it.each([
    [{ status: "ok", protected: false }, undefined],
    [{ status: "unsupported" }, true],
    [{ status: "ok" }, true],
    [{ status: "ok", protected: true }, true],
    [{ status: "ambiguous" }, true],
    [{ status: "error" }, true],
    [{}, true],
  ])(
    "on Linux, protects a window unless its guard (%j) cleared it, and asks again for a missing name",
    async (guard, marked) => {
      const frame = { x: 0, y: 0, width: 500, height: 400 };
      let asked = 0;
      const { helper } = fakeHelper((request) => {
        if (request.op === "app") return { status: "ok", ...(asked++ ? { name: "Notes" } : {}) };
        return request.op === "guard" ? guard : { status: "ok", frame };
      });
      const backend = linuxBackend({
        wayland: true,
        atspi: helper,
        ownPids: new Set([1]),
        screen: {
          getDisplayMatching: () => ({ scaleFactor: 1 }),
          getDisplayNearestPoint: () => ({ scaleFactor: 1 }),
        },
        stack: async () => ({
          list: [{ pid: 9, appId: "notes", title: "Notes", frame, layer: 0, order: null }],
          space: {
            toDevice: (at) => at,
            toDeviceRect: (rect) => rect,
            fromDeviceRect: (rect) => rect,
          },
        }),
      });
      const [unnamed] = (await backend.windowsIn(frame, new AbortController().signal)) ?? [];
      const [covered] = (await backend.windowsIn(frame, new AbortController().signal)) ?? [];
      expect([unnamed?.app, covered?.app]).toEqual(["notes", "Notes"]);
      expect(covered?.protected).toBe(marked);
    },
  );

  it("rejects incomplete region window lists", async () => {
    const { helper } = fakeHelper(() => ({
      status: "ok",
      windows: [{ pid: 1, appId: "mail", frame: { x: 0, y: 0, width: 30, height: 30 } }, {}],
    }));
    expect(
      await helperBackend(helper, null).windowsIn(
        { x: 0, y: 0, width: 25, height: 30 },
        new AbortController().signal,
      ),
    ).toBeNull();
  });

  it("treats a reply without a known status or window as an error", async () => {
    const { helper } = fakeHelper(() => ({ status: "maybe" }));
    const backend = helperBackend(helper, null);
    await expect(backend.hit({ x: 0, y: 0 }, new AbortController().signal)).resolves.toEqual({
      status: "error",
    });
  });

  it("returns focus through the Windows helper on one long-lived process", async () => {
    const { helper, started } = fakeHelper(() => ({ status: "ok" }));
    const backend = helperBackend(helper, layoutScale([], []));
    backend.warm?.();
    await backend.remember?.();
    await backend.restore?.();
    await backend.remember?.();
    expect(started).toHaveLength(1);
    expect(started[0]!.requests.map(({ op }) => op)).toEqual([
      "ready",
      "front",
      "restore",
      "front",
    ]);
    expect(backend.haptic).toBeUndefined();
  });
});
