import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "@rakazo/auth";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@rakazo/core";
import { recordSecurityEvent } from "@rakazo/db";
import type { AdminAccountTarget } from "./account-target.js";
import { adminAccountTarget, findAdminAccountByTarget } from "./account-target.js";
import type { AdminCommand, AdminDbContext, AdminResult } from "./admin-command.js";
import { AdminCommandError } from "./admin-command.js";

type PasswordResetMode = "prompt" | "stdin" | "generate";

export type PasswordResetIO = {
  stdin: Pick<
    NodeJS.ReadStream,
    "isTTY" | "isRaw" | "setRawMode" | "resume" | "pause" | "on" | "off"
  > &
    AsyncIterable<Buffer | string>;
  stderr: Pick<NodeJS.WriteStream, "write">;
};

const MAX_STDIN_BYTES = MAX_PASSWORD_LENGTH * 4 + 2;

export const accountPasswordResetCommand: AdminCommand = {
  path: ["account", "password-reset"],
  usage: "<email|userId> [--stdin | --generate]",
  flags: ["stdin", "generate"],
  parse: ([rawTarget, ...extra], flags) => {
    const target = adminAccountTarget(rawTarget);
    if (!target || extra.length || (flags.stdin && flags.generate)) return null;
    const mode: PasswordResetMode = flags.generate ? "generate" : flags.stdin ? "stdin" : "prompt";
    return (context) => resetAccountPassword(context, target, mode);
  },
};

export async function resetAccountPassword(
  context: Pick<AdminDbContext, "prisma">,
  target: AdminAccountTarget,
  mode: PasswordResetMode,
  io: PasswordResetIO = { stdin: process.stdin, stderr: process.stderr },
): Promise<AdminResult> {
  const user = await findAdminAccountByTarget(context.prisma, target);
  const password = await resolvePassword(mode, io);
  validatePasswordLength(password);
  const hashedPassword = await hashPassword(password);

  const { sessionsRevoked } = await context.prisma.$transaction(async (tx) => {
    const updated = await tx.account.updateMany({
      where: { userId: user.id, providerId: "credential" },
      data: { password: hashedPassword },
    });
    if (updated.count === 0) {
      await tx.account.create({
        data: {
          id: randomUUID(),
          accountId: user.id,
          providerId: "credential",
          userId: user.id,
          password: hashedPassword,
        },
      });
    }
    const revoked = await tx.session.deleteMany({ where: { userId: user.id } });
    await tx.pageApp.deleteMany({ where: { userId: user.id } });
    return { sessionsRevoked: revoked.count };
  });

  await recordSecurityEvent({
    type: "auth.password.changed",
    userId: user.id,
    metadata: { by: "operator", via: "admin-cli" },
  });

  if (mode === "generate") {
    return {
      text: `Password reset for ${user.email} (${user.id}).\nNew password: ${password}`,
      json: { userId: user.id, email: user.email, password, sessionsRevoked },
    };
  }
  return {
    text: `Password reset for ${user.email} (${user.id}).`,
    json: { userId: user.id, email: user.email, sessionsRevoked },
  };
}

function validatePasswordLength(password: string) {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new AdminCommandError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new AdminCommandError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
  }
}

async function resolvePassword(mode: PasswordResetMode, io: PasswordResetIO): Promise<string> {
  if (mode === "generate") return randomBytes(24).toString("base64url");
  if (mode === "stdin") return readPasswordFromStdin(io.stdin);
  if (!io.stdin.isTTY || typeof io.stdin.setRawMode !== "function") {
    throw new AdminCommandError(
      "Interactive password prompt requires a TTY; pass --stdin or --generate instead",
    );
  }
  const first = await promptHiddenPassword("New password: ", io);
  const second = await promptHiddenPassword("Confirm password: ", io);
  if (first !== second) throw new AdminCommandError("Passwords do not match");
  return first;
}

async function readPasswordFromStdin(stdin: AsyncIterable<Buffer | string>): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stdin) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buffer.length;
    if (totalBytes > MAX_STDIN_BYTES) {
      throw new AdminCommandError(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
}

function promptHiddenPassword(label: string, io: PasswordResetIO): Promise<string> {
  const { stdin, stderr } = io;
  return new Promise((resolve, reject) => {
    const chars: string[] = [];
    const wasRaw = stdin.isRaw === true;
    stderr.write(label);
    stdin.setRawMode?.(true);
    stdin.resume();

    const finish = (outcome: { value: string } | { error: Error }) => {
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      stderr.write("\n");
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.value);
    };

    const onEnd = () => finish({ value: chars.join("") });
    const onError = (error: Error) => finish({ error });
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text.startsWith("\u001b")) return;
      for (const ch of text) {
        if (ch === "\u0003") {
          finish({ error: new AdminCommandError("Password reset cancelled") });
          return;
        }
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          finish({ value: chars.join("") });
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          chars.pop();
          continue;
        }
        if (ch >= " ") chars.push(ch);
      }
    };

    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
  });
}
