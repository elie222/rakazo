import { randomBytes, randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { UserDevices, userDeviceForwardSecret } from "@rakazo/adapters";
import { checkBreachedPassword, hashPassword, revokeMcpOAuthGrants } from "@rakazo/auth";
import { isMessagingEmail, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@rakazo/core";
import { lockOwner, recordSecurityEvent } from "@rakazo/db";
import { bestEffort, getLogger } from "@rakazo/logging";
import type { AdminAccountTarget } from "./account-target.js";
import { adminAccountTarget, findAdminAccountByTarget } from "./account-target.js";
import type { AdminCommand, AdminContext, AdminResult } from "./admin-command.js";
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

type PasswordResetContext = Pick<AdminContext, "prisma"> & {
  env?: Pick<AdminContext["env"], "passwordAuth" | "breachedPasswordCheck" | "encryptionKey">;
  io?: PasswordResetIO;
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
    return (context) =>
      resetAccountPassword(context, target, mode, (context as PasswordResetContext).io);
  },
};

export async function resetAccountPassword(
  context: PasswordResetContext,
  target: AdminAccountTarget,
  mode: PasswordResetMode,
  io: PasswordResetIO = { stdin: process.stdin, stderr: process.stderr },
  checkBreached: (password: string) => Promise<boolean> = (password) =>
    checkBreachedPassword(password, getLogger()),
): Promise<AdminResult> {
  if (context.env?.passwordAuth === false) {
    throw new AdminCommandError("Password authentication is disabled on this deployment");
  }
  const user = await findAdminAccountByTarget(context.prisma, target);
  if (isMessagingEmail(user.email)) {
    throw new AdminCommandError("Cannot reset password for a messaging-only account");
  }
  const password = await resolvePassword(mode, io);
  validatePasswordLength(password);
  if (
    mode !== "generate" &&
    context.env?.breachedPasswordCheck &&
    (await checkBreached(password))
  ) {
    throw new AdminCommandError("This password appears in a known data breach; choose another");
  }
  const hashedPassword = await hashPassword(password);

  const { sessionsRevoked, revokedDeviceIds } = await context.prisma.$transaction(async (tx) => {
    await lockOwner(tx, user.id, "password-reset");
    await lockOwner(tx, user.id, "user-devices");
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
    await tx.desktopPushDevice.deleteMany({ where: { userId: user.id } });
    await tx.pageApp.deleteMany({ where: { userId: user.id } });
    await revokeMcpOAuthGrants(tx, user.id);
    // Invalidate outstanding password-reset links and other user-bound single-use tokens.
    await tx.verification.deleteMany({ where: { value: user.id } });
    const activeDevices = await tx.userDevice.findMany({
      where: { userId: user.id, revokedAt: null },
      select: { id: true },
    });
    if (activeDevices.length) {
      await tx.userDevice.updateMany({
        where: { id: { in: activeDevices.map((d) => d.id) }, revokedAt: null },
        data: { revokedAt: new Date(), revokedBy: "session" },
      });
    }
    return {
      sessionsRevoked: revoked.count,
      revokedDeviceIds: activeDevices.map((d) => d.id),
    };
  });

  if (revokedDeviceIds.length) {
    const devices = context.env?.encryptionKey
      ? new UserDevices({
          prisma: context.prisma,
          forwardSecret: userDeviceForwardSecret(context.env.encryptionKey),
        })
      : undefined;
    for (const deviceId of revokedDeviceIds) {
      await recordSecurityEvent({
        type: "device.revoked",
        userId: user.id,
        metadata: { deviceId, by: "session" },
      });
      if (devices) {
        await bestEffort(
          "password reset device disconnect",
          devices.disconnect(deviceId, "session-ended"),
        );
      }
    }
  }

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

type PromptState = {
  pending: string;
  decoder: StringDecoder;
  escape: "none" | "esc" | "csi" | "ss3";
  skipLeadingLf: boolean;
};

async function resolvePassword(mode: PasswordResetMode, io: PasswordResetIO): Promise<string> {
  if (mode === "generate") return randomBytes(24).toString("base64url");
  if (mode === "stdin") return readPasswordFromStdin(io.stdin);
  if (!io.stdin.isTTY || typeof io.stdin.setRawMode !== "function") {
    throw new AdminCommandError(
      "Interactive password prompt requires a TTY; pass --stdin or --generate instead",
    );
  }
  const state: PromptState = {
    pending: "",
    decoder: new StringDecoder("utf8"),
    escape: "none",
    skipLeadingLf: false,
  };
  const first = await promptHiddenPassword("New password: ", io, state);
  const second = await promptHiddenPassword("Confirm password: ", io, state);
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

function promptHiddenPassword(
  label: string,
  io: PasswordResetIO,
  state: PromptState,
): Promise<string> {
  const { stdin, stderr } = io;
  return new Promise((resolve, reject) => {
    const chars: string[] = [];
    const wasRaw = stdin.isRaw === true;
    let done = false;
    stderr.write(label);
    stdin.setRawMode?.(true);

    const finish = (outcome: { value: string } | { error: Error }) => {
      if (done) return;
      done = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("error", onError);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      stderr.write("\n");
      if ("error" in outcome) reject(outcome.error);
      else resolve(outcome.value);
    };

    const consume = (text: string): boolean => {
      const codePoints = Array.from(text);
      let start = 0;
      if (state.skipLeadingLf && codePoints.length > 0) {
        state.skipLeadingLf = false;
        if (codePoints[0] === "\n") start = 1;
      }
      for (let i = start; i < codePoints.length; i += 1) {
        const ch = codePoints[i]!;
        if (state.escape === "esc") {
          if (ch === "[") state.escape = "csi";
          else if (ch === "O") state.escape = "ss3";
          else state.escape = "none";
          continue;
        }
        if (state.escape === "ss3") {
          state.escape = "none";
          continue;
        }
        if (state.escape === "csi") {
          if (ch >= "@" && ch <= "~") state.escape = "none";
          continue;
        }
        if (ch === "\u001b") {
          state.escape = "esc";
          continue;
        }
        if (ch === "\u0003") {
          state.pending = "";
          finish({ error: new AdminCommandError("Password reset cancelled") });
          return true;
        }
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          // Swallow the trailing \n of a \r\n pair (even if split across chunks) and carry any remaining pasted input.
          let nextIndex = i + 1;
          if (ch === "\r") {
            if (codePoints[nextIndex] === "\n") nextIndex += 1;
            else if (nextIndex === codePoints.length) state.skipLeadingLf = true;
          }
          state.pending = codePoints.slice(nextIndex).join("");
          finish({ value: chars.join("") });
          return true;
        }
        if (ch === "\u007f" || ch === "\b") {
          chars.pop();
          continue;
        }
        if (ch >= " " || ch === "\t") chars.push(ch);
      }
      return false;
    };

    const onEnd = () => {
      const tail = state.decoder.end();
      if (tail && consume(tail)) return;
      finish({ value: chars.join("") });
    };
    const onError = (error: Error) => finish({ error });
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : state.decoder.write(chunk);
      if (text) consume(text);
    };

    if (state.pending) {
      const queued = state.pending;
      state.pending = "";
      if (consume(queued)) return;
    }

    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("error", onError);
    stdin.resume();
  });
}
