import { EventEmitter } from "node:events";
import { verifyPassword } from "@rakazo/auth";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { installSecurityEventStore } from "@rakazo/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PasswordResetIO } from "./account-password-reset.js";
import { resetAccountPassword } from "./account-password-reset.js";

const user = { id: "user_1", email: "person@example.test" };

function createFakePrisma(options: { hasCredential?: boolean; sessionsRevoked?: number } = {}) {
  const findMany = vi.fn().mockResolvedValue([user]);
  const findUnique = vi.fn().mockResolvedValue(user);
  const accountUpdateMany = vi.fn().mockResolvedValue({ count: options.hasCredential ? 1 : 0 });
  const accountCreate = vi.fn().mockResolvedValue({ id: "acc_1" });
  const sessionDeleteMany = vi.fn().mockResolvedValue({ count: options.sessionsRevoked ?? 2 });
  const desktopPushDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const pageAppDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const oauthConsentDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const oauthRefreshTokenDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const oauthAccessTokenDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const verificationDeleteMany = vi.fn().mockResolvedValue({ count: 1 });
  const userDeviceFindMany = vi.fn().mockResolvedValue([{ id: "dev_1" }]);
  const userDeviceUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
  const queryRaw = vi.fn().mockResolvedValue([{ lock: "" }]);
  const securityEventCreate = vi.fn().mockResolvedValue({ id: "sec_1" });
  const tx = {
    $queryRaw: queryRaw,
    account: { updateMany: accountUpdateMany, create: accountCreate },
    session: { deleteMany: sessionDeleteMany },
    desktopPushDevice: { deleteMany: desktopPushDeleteMany },
    pageApp: { deleteMany: pageAppDeleteMany },
    oauthConsent: { deleteMany: oauthConsentDeleteMany },
    oauthRefreshToken: { deleteMany: oauthRefreshTokenDeleteMany },
    oauthAccessToken: { deleteMany: oauthAccessTokenDeleteMany },
    verification: { deleteMany: verificationDeleteMany },
    userDevice: { findMany: userDeviceFindMany, updateMany: userDeviceUpdateMany },
  };
  const prisma = {
    user: { findMany, findUnique },
    securityEvent: { create: securityEventCreate },
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;
  return {
    prisma,
    findMany,
    findUnique,
    queryRaw,
    accountUpdateMany,
    accountCreate,
    sessionDeleteMany,
    desktopPushDeleteMany,
    pageAppDeleteMany,
    oauthConsentDeleteMany,
    oauthRefreshTokenDeleteMany,
    oauthAccessTokenDeleteMany,
    verificationDeleteMany,
    userDeviceFindMany,
    userDeviceUpdateMany,
    securityEventCreate,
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

function createTtyIO(responses: readonly (string | Buffer)[]): {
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
          emitter.emit("data", typeof next === "string" ? Buffer.from(next, "utf8") : next);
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

afterEach(() => {
  installSecurityEventStore(undefined);
});

describe("resetAccountPassword", () => {
  it("generates a strong password, locks the owner, creates a credential row when missing, and includes it in output", async () => {
    const db = createFakePrisma({ hasCredential: false, sessionsRevoked: 3 });
    installSecurityEventStore(db.prisma);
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

    expect(db.queryRaw).toHaveBeenCalledTimes(2);
    expect(db.accountCreate).toHaveBeenCalledTimes(1);
    const created = db.accountCreate.mock.calls[0]?.[0]?.data;
    expect(created).toMatchObject({
      accountId: "user_1",
      providerId: "credential",
      userId: "user_1",
    });
    expect(await verifyPassword({ hash: created.password, password })).toBe(true);
    expect(db.sessionDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.desktopPushDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.pageAppDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.oauthConsentDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.oauthRefreshTokenDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.oauthAccessTokenDeleteMany).toHaveBeenCalledWith({ where: { userId: "user_1" } });
    expect(db.verificationDeleteMany).toHaveBeenCalledWith({ where: { value: "user_1" } });
    expect(db.userDeviceUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["dev_1"] }, revokedAt: null },
      data: expect.objectContaining({ revokedBy: "session" }),
    });
    expect(db.securityEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: "auth.password.changed",
        userId: "user_1",
        metadata: { by: "operator", via: "admin-cli" },
      }),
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

  it("prompts twice on a TTY without echoing characters, preserves tabs, ignores mid-chunk arrow keys, and handles backspace", async () => {
    const db = createFakePrisma({ hasCredential: true, sessionsRevoked: 0 });
    const { io, stderrWrites, rawModeCalls } = createTtyIO([
      "my\u001b[D\tsecretX\x7f-pw\r",
      "my\tsecret\u001b[C-pw\r",
    ]);

    const result = await resetAccountPassword(
      { prisma: db.prisma },
      { kind: "email", email: "person@example.test" },
      "prompt",
      io,
    );

    expect(stderrWrites).toEqual(["New password: ", "\n", "Confirm password: ", "\n"]);
    expect(rawModeCalls).toEqual([true, false, true, false]);
    expect(result.text).not.toContain("my\tsecret-pw");
    const hash = db.accountUpdateMany.mock.calls[0]?.[0]?.data?.password;
    expect(await verifyPassword({ hash, password: "my\tsecret-pw" })).toBe(true);
  });

  it("handles pasted confirmation (including split CRLF) and split multi-byte UTF-8 chunks on a TTY", async () => {
    const db = createFakePrisma({ hasCredential: true, sessionsRevoked: 0 });
    const pasted = createTtyIO(["pasted-secret\r", "\npasted-secret\r\n"]);
    await resetAccountPassword(
      { prisma: db.prisma },
      { kind: "id", id: "user_1" },
      "prompt",
      pasted.io,
    );
    const pastedHash = db.accountUpdateMany.mock.calls[0]?.[0]?.data?.password;
    expect(await verifyPassword({ hash: pastedHash, password: "pasted-secret" })).toBe(true);

    // Split a 4-byte UTF-8 character across two data events.
    const emitter = new EventEmitter();
    const stdin = Object.assign(emitter, {
      isTTY: true,
      isRaw: false,
      setRawMode: vi.fn(),
      resume: vi.fn(),
      pause: vi.fn(),
      async *[Symbol.asyncIterator]() {},
    });
    const full = Buffer.from("pass-🔑-word\n", "utf8");
    const splitAt = full.indexOf(0xf0) + 2;
    let calls = 0;
    stdin.resume.mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        queueMicrotask(() => {
          emitter.emit("data", full.subarray(0, splitAt));
          emitter.emit("data", full.subarray(splitAt));
        });
      } else {
        queueMicrotask(() => emitter.emit("data", full));
      }
      return stdin;
    });
    await resetAccountPassword({ prisma: db.prisma }, { kind: "id", id: "user_1" }, "prompt", {
      stdin: stdin as unknown as PasswordResetIO["stdin"],
      stderr: { write: vi.fn() },
    });
    const utf8Hash = db.accountUpdateMany.mock.calls[1]?.[0]?.data?.password;
    expect(await verifyPassword({ hash: utf8Hash, password: "pass-🔑-word" })).toBe(true);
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

  it("refuses resets when password authentication is disabled or the password is breached", async () => {
    const db = createFakePrisma();
    await expect(
      resetAccountPassword(
        {
          prisma: db.prisma,
          env: { passwordAuth: false, breachedPasswordCheck: false, encryptionKey: "" },
        },
        { kind: "id", id: "user_1" },
        "generate",
        createStdinIO([]),
      ),
    ).rejects.toThrow("Password authentication is disabled");

    const checkBreached = vi.fn().mockResolvedValue(true);
    await expect(
      resetAccountPassword(
        {
          prisma: db.prisma,
          env: { passwordAuth: true, breachedPasswordCheck: true, encryptionKey: "" },
        },
        { kind: "id", id: "user_1" },
        "stdin",
        createStdinIO(["password1234\n"]),
        checkBreached,
      ),
    ).rejects.toThrow("known data breach");
    expect(checkBreached).toHaveBeenCalledWith("password1234");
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

  it("throws when the target account does not exist or is messaging-only", async () => {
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

    db.findUnique.mockResolvedValueOnce({
      id: "msg_1",
      email: "telegram-123@messaging.invalid",
    });
    await expect(
      resetAccountPassword(
        { prisma: db.prisma },
        { kind: "id", id: "msg_1" },
        "generate",
        createStdinIO([]),
      ),
    ).rejects.toThrow("messaging-only");
  });
});
