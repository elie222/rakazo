import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DiagnosticRingBuffer,
  mergeDiagnosticEntries,
  readSharedDiagnosticEntries,
  resolveSharedDiagnosticLogPath,
} from "./diagnostic-ring-buffer.js";
import type { LogEvent } from "./types.js";

function makeEvent(overrides: Partial<LogEvent> = {}): LogEvent {
  return {
    timestamp: "2026-11-29T10:00:00.000Z",
    level: "error",
    message: "request failed",
    "service.name": "rakazo-api",
    ...overrides,
  };
}

describe("DiagnosticRingBuffer", () => {
  it("keeps only warn/error/error-payload events and evicts oldest in O(1) when full", () => {
    const buf = new DiagnosticRingBuffer(3);
    buf.write(makeEvent({ level: "info", message: "ignored info" }));
    buf.write(makeEvent({ timestamp: "2026-11-29T10:00:01.000Z", message: "err 1" }));
    buf.write(
      makeEvent({ timestamp: "2026-11-29T10:00:02.000Z", level: "warn", message: "warn 2" }),
    );
    buf.write(makeEvent({ timestamp: "2026-11-29T10:00:03.000Z", message: "err 3" }));
    buf.write(makeEvent({ timestamp: "2026-11-29T10:00:04.000Z", message: "err 4" }));

    const items = buf.snapshot();
    expect(items.map((item) => item.msg)).toEqual(["warn 2", "err 3", "err 4"]);
    expect(buf.stats()).toEqual({ capacity: 3, stored: 3, evicted: 1 });
  });

  it("groups repeated issues by normalized fingerprint and sorts errors before warnings", () => {
    const buf = new DiagnosticRingBuffer(10);
    buf.write(
      makeEvent({
        timestamp: "2026-11-29T10:00:01.000Z",
        level: "warn",
        message: "slow query 12345ms",
      }),
    );
    buf.write(
      makeEvent({
        timestamp: "2026-11-29T10:00:02.000Z",
        level: "error",
        message: "failed run 11111111-2222-3333-4444-555555555555",
        error: { name: "TimeoutError", message: "timed out after 30000ms" },
      }),
    );
    buf.write(
      makeEvent({
        timestamp: "2026-11-29T10:00:05.000Z",
        level: "error",
        message: "failed run aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        error: { name: "TimeoutError", message: "timed out after 45000ms" },
      }),
    );

    const summary = buf.summarizeIssues();
    expect(summary).toHaveLength(2);
    expect(summary[0]?.level).toBe("error");
    expect(summary[0]?.count).toBe(2);
    expect(summary[0]?.firstSeen).toBe("2026-11-29T10:00:02.000Z");
    expect(summary[0]?.lastSeen).toBe("2026-11-29T10:00:05.000Z");
    expect(summary[1]?.level).toBe("warn");
  });

  it("captures reason, run.failure, job.type, and model/bot/run metadata on warn events", () => {
    const buf = new DiagnosticRingBuffer(8);
    buf.write(
      makeEvent({
        level: "warn",
        message: "run.failed",
        "job.type": "run.continue",
        "run.failure": "ModelAccountError",
        reason: 'openai-compatible API error (404): Model "gpt-6-astra" not supported',
        "model.provider": "openai-compatible",
        "model.id": "gpt-6-astra",
        "bot.id": "bot-123",
        "run.id": "run-456",
      }),
    );
    const [entry] = buf.snapshot();
    expect(entry?.op).toBe("run.continue");
    expect(entry?.errorName).toBe("ModelAccountError");
    expect(entry?.errorMsg).toContain("gpt-6-astra");
    expect(entry?.meta).toEqual({
      model: "openai-compatible/gpt-6-astra",
      botId: "bot-123",
      runId: "run-456",
    });
  });

  it("ignores non-blocking logOnly audit events", () => {
    const buf = new DiagnosticRingBuffer(8);
    buf.write(
      makeEvent({
        level: "error",
        message: "row-security: Session.findFirst queried without space context",
        logOnly: true,
      }),
    );
    buf.write(
      makeEvent({
        level: "error",
        message: "row-security: blocked query",
        logOnly: false,
      }),
    );
    const entries = buf.snapshot();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.msg).toContain("blocked query");
  });

  it("clears stored entries and stats cleanly", () => {
    const buf = new DiagnosticRingBuffer(4);
    buf.write(makeEvent({ message: "boom" }));
    expect(buf.snapshot()).toHaveLength(1);
    buf.clear();
    expect(buf.snapshot()).toEqual([]);
    expect(buf.stats()).toEqual({ capacity: 4, stored: 0, evicted: 0 });
  });

  it("captures info-level failed tool completions and browser failure metadata", () => {
    const buf = new DiagnosticRingBuffer(8);
    buf.write(
      makeEvent({
        level: "info",
        "service.name": "rakazo-worker",
        message: "agent.tool.completed",
        tool: "browser_navigate",
        "tool.outcome": "error",
        "tool.duration_ms": 1420,
        "thread.id": "thread-9",
      }),
    );
    buf.write(
      makeEvent({
        level: "warn",
        "service.name": "rakazo-worker",
        message: "browser.molipanda.failed",
        browserOp: "browser_navigate",
        status: 502,
        host: "example.com",
        "error.detail": "upstream timeout",
      }),
    );

    const entries = buf.snapshot();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.level).toBe("warn");
    expect(entries[0]?.op).toBe("browser_navigate");
    expect(entries[0]?.meta).toMatchObject({
      tool: "browser_navigate",
      outcome: "error",
      durationMs: "1420",
      threadId: "thread-9",
    });
    expect(entries[1]?.op).toBe("browser_navigate");
    expect(entries[1]?.errorMsg).toBe("upstream timeout");
    expect(entries[1]?.meta).toMatchObject({
      browserOp: "browser_navigate",
      status: "502",
      host: "example.com",
    });
  });

  it("persists and merges cross-service diagnostic entries via shared DATA_DIR log", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "rakazo-diag-"));
    try {
      const sharedPath = resolveSharedDiagnosticLogPath(tmpDir);
      expect(sharedPath).toBe(path.join(tmpDir, "diagnostics", "events.jsonl"));

      const workerBuf = new DiagnosticRingBuffer(8, { persistPath: sharedPath });
      workerBuf.write(
        makeEvent({
          timestamp: "2026-12-13T01:00:01.000Z",
          level: "warn",
          "service.name": "rakazo-worker",
          message: "browser.molipanda.failed",
          browserOp: "browser_snapshot",
        }),
      );

      const apiBuf = new DiagnosticRingBuffer(8, { persistPath: sharedPath });
      apiBuf.write(
        makeEvent({
          timestamp: "2026-12-13T01:00:02.000Z",
          level: "error",
          "service.name": "rakazo-api",
          message: "rpc failed",
          "rpc.path": "chat.send",
        }),
      );

      const persisted = readSharedDiagnosticEntries(tmpDir);
      expect(persisted).toHaveLength(2);

      const merged = mergeDiagnosticEntries(apiBuf.snapshot(), persisted);
      expect(merged).toHaveLength(2);
      expect(merged.map((e) => e.service)).toEqual(["rakazo-worker", "rakazo-api"]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
