import { EventEmitter } from "node:events";
import { verifyPassword } from "@rakazo/auth";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PasswordResetIO } from "./account-password-reset.js";

const recordSecurityEvent = vi.hoisted(() => vi.fn());
vi.mock("@rakazo/db", () => ({ recordSecurityEvent }));

const { resetAccountPassword } = await import("./account-password-reset.js");

const user = { id: "user_1", email: "person@example.test" };

function createFakePrisma(options: { hasCredential?: boolean; sessionsRevoked?: number } = {}) {
  const findMany = vi.fn().mockResolvedValue([user]);
  const findUnique = vi.fn().mockResolvedValue(user);
  const accountUpdateMany = vi.fn().mockResolvedValue({ count: options.hasCredential ? 1 : 0 });
  const accountCreate = vi.fn().mockResolvedValue({ id: "acc_1" });
  const sessionDeleteMany = vi.fn().mockResolvedValue({ count: options.sessionsRevoked ?? 2 });
  const pageAppDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const tx = {
    account: { updateMany: accountUpdateMany, create: accountCreate },
    session: { deleteMany: sessionDeleteMany },
    pageApp: { deleteMany: pageAppDeleteMany },
  };
  const prisma = {
    user: { findMany, findUnique },
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;
  return {
    prisma,
    findMany,
    findUnique,
    accountUpdateMany,
    accountCreate,
    sessionDeleteMany,
    pageAppDeleteMany,
  };
}

function createStdinIO(chunks: readonly string[]): PasswordResetIO {
  const emitter = new EventEmitter();
  const stdin = Object.assign(emitter, {
    isTTY: false,
    isRaw: false,
    setRawMode: vi.fn(),
    resume: vi.fn(),
    pause: vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield Buffer.from(chunk, "utf8");
    },
  });
  return {
    stdin: stdin as unknown as PasswordResetIO["stdin"],
    stderr: { write: vi.fn().mockReturnValue(true) },
  };
}

function createTtyIO(responses: readonly string[]): {
  io: PasswordResetIO;
  stderrWrites: string[];
  rawModeCalls: boolean[];
} {
  const emitter = new EventEmitter();
  const stderrWrites: string[] = [];
  const rawModeCalls: boolean[] = [];
  let promptIndex = 0;
  const stdin = Object.assign(emitter, {
    isTTY: true,
    isRaw: false,
    setRawMode: vi.fn((mode: boolean) => {
      rawModeCalls.push(mode);
      stdin.isRaw = mode;
      return stdin;
    }),
    resume: vi.fn(() => {
      const next = responses[promptIndex++];
      if (next !== undefined) {
        queueMicrotask(() => {
          emitter.emit("data", Buffer.from(next, "utf8"));
        });
      }
      return stdin;
    }),
    pause: vi.fn(),
    async *[Symbol.asyncIterator]() {
      // Unused in TTY mode
    },
  });
  return {
    io: {
      stdin: stdin as unknown as PasswordResetIO["stdin"],
      stderr: {
        write: vi.fn((chunk: string) => {
          stderrWrites.push(chunk);
          return true;
        }),
      },
    },
    stderrWrites,
    rawModeCalls,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("resetAccountPassword", () => {
  it("generates a strong password, creates a credential row when missing, and includes it in output", async () => {
    const db = createFakePrisma({ hasCredential: false, sessionsRevoked: 3 });
    const result = await resetAccountPassword(
      { prisma: db.prisma },
      { kind: "email", email: "person@example.test" },
      "generate",
      createStdinIO([]),
    );

    const password = result.json.password as string;
    expect(password.length).toBeGreaterThanOrEqual(MIN_PASSWORD_LENGTH);
    expect(password.length).toBeLessThanOrEqual(MAX_PASSWORD_LENGTH);
    expect(result.text).toContain(password);
    expect(result.json).toEqual({
      userId: "user_1",
      email: "person@example.test",
      password,
      sessionsRevoked: 3,
    });

    expect(db.accountCreate).toHaveBeenCalledTimes(1);
    const created = db.accountCreate.mock.calls[0]?.[0]?.data;
    expect(created).toMatchObject({
      accountId: "user_1",
      providerId: "credential",
      userId: "user_1",
    });
    expect(await verifyPassword({ hash: created.password, password })).toBe(true);
    expect(db.sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.pageAppDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(recordSecurityEvent).toHaveBeenCalledWith({
      type: "auth.password.changed",
      userId: "user_1",
      metadata: { by: "operator", via: "admin-cli" },
    });
  });

  it("reads password from stdin, strips trailing CRLF, updates existing credential, and never echoes password", async () => {
    const db = createFakePrisma({ hasCredential: true, sessionsRevoked: 1 });
    const secret = "correct-horse-battery-staple";
    const result = await resetAccountPassword(
      { prisma: db.prisma },
      { kind: "id", id: "user_1" },
      "stdin",
      createStdinIO([`${secret}\r\n`]),
    );

    expect(result.text).toBe("Password reset for person@example.test (user_1).");
    expect(result.text).not.toContain(secret);
    expect(result.json).toEqual({
      userId: "user_1",
      email: "person@example.test",
      sessionsRevoked: 1,
    });
    expect(db.accountCreate).not.toHaveBeenCalled();
    const hash = db.accountUpdateMany.mock.calls[0]?.[0]?.data?.password;
    expect(await verifyPassword({ hash, password: secret })).toBe(true);
  });

  it("prompts twice on a TTY without echoing characters and handles backspace", async () => {
    const db = createFakePrisma({ hasCredential: true, sessionsRevoked: 0 });
    const { io, stderrWrites, rawModeCalls } = createTtyIO([
      "my-secretX\x7f-pw\r",
      "my-secret-pw\r",
    ]);

    const result = await resetAccountPassword(
      { prisma: db.prisma },
      { kind: "email", email: "person@example.test" },
      "prompt",
      io,
    );

    expect(stderrWrites).toEqual(["New password: ", "\n", "Confirm password: ", "\n"]);
    expect(rawModeCalls).toEqual([true, false, true, false]);
    expect(result.text).not.toContain("my-secret-pw");
    const hash = db.accountUpdateMany.mock.calls[0]?.[0]?.data?.password;
    expect(await verifyPassword({ hash, password: "my-secret-pw" })).toBe(true);
  });

  it("refuses mismatched TTY prompts and Ctrl+C cancellation", async () => {
    const db = createFakePrisma();
    const mismatch = createTtyIO(["first-password\r", "second-password\r"]);
    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "user_1" },
        "prompt",
        mismatch.io,
      ),
    ).rejects.toThrow("Passwords do not match");

    const cancelled = createTtyIO(["partial\x03"]);
    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "user_1" },
        "prompt",
        cancelled.io,
      ),
    ).rejects.toThrow("Password reset cancelled");
    expect(cancelled.rawModeCalls).toEqual([true, false]);
  });

  it("refuses interactive prompt when stdin is not a TTY", async () => {
    const db = createFakePrisma();
    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "user_1" },
        "prompt",
        createStdinIO([]),
      ),
    ).rejects.toThrow("--stdin or --generate");
  });

  it("enforces password length bounds", async () => {
    const db = createFakePrisma();
    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "user_1" },
        "stdin",
        createStdinIO([`${"a".repeat(MIN_PASSWORD_LENGTH - 1)}\n`]),
      ),
    ).rejects.toThrow(`at least ${MIN_PASSWORD_LENGTH}`);

    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "user_1" },
        "stdin",
        createStdinIO([`${"a".repeat(MAX_PASSWORD_LENGTH + 1)}\n`]),
      ),
    ).rejects.toThrow(`at most ${MAX_PASSWORD_LENGTH}`);
  });

  it("throws when the target account does not exist", async () => {
    const db = createFakePrisma();
    db.findUnique.mockResolvedValueOnce(null);
    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "missing" },
        "generate",
        createStdinIO([]),
      ),
    ).rejects.toThrow("No account has that id");
  });
});
