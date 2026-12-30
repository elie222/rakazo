// Operator-only: bot-email-policy.js status <email> | limit <email> <0..1000> | replies|approvals <email> on|off | allow|deny <email> <recipient>

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters/key-provider";
import { BotEmailRecipientSchema } from "@rakazo/contracts";
import { errorMessage } from "@rakazo/core";
import { createDb, lockRows, runAsSystem } from "@rakazo/db";

export async function runBotEmailPolicy(
  args: readonly string[],
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ status: number; stdout: string; stderr: string }> {
  const [action, address, value, ...extra] = args;
  const recipient = BotEmailRecipientSchema.safeParse(value?.trim());
  if (
    !address ||
    extra.length ||
    !(
      (action === "status" && value === undefined) ||
      (action === "limit" && /^(?:0|[1-9]\d{0,3})$/.test(value ?? "") && Number(value) <= 1000) ||
      ((action === "replies" || action === "approvals") && (value === "on" || value === "off")) ||
      ((action === "allow" || action === "deny") && recipient.success)
    )
  ) {
    return {
      status: 2,
      stdout: "",
      stderr:
        "Usage: bot-email-policy.js status <email> | limit <email> <0..1000> | replies|approvals <email> on|off | allow|deny <email> <recipient>\n",
    };
  }

  const rawEnv: NodeJS.ProcessEnv = { ...sourceEnv };
  await unwrapEnvFromKeyManager(rawEnv);
  if (!rawEnv.DATABASE_URL) throw new Error("DATABASE_URL is required");
  const { prisma, pool } = createDb(rawEnv.DATABASE_URL, {
    keyProvider: contentKeyProviderFromEnv(rawEnv),
  });
  let stdout = "";
  try {
    await runAsSystem("manage an account's bot email sending policy", () =>
      prisma.$transaction(async (tx) => {
        const matches = await tx.user.findMany({
          where: { email: { equals: address.trim(), mode: "insensitive" } },
          select: { id: true },
          take: 2,
        });
        if (matches.length !== 1) throw new Error("No single account has that email");
        const userId = matches[0]!.id;
        await lockRows(tx, { user: userId }, { mode: "noKeyUpdate" });
        const select = {
          botEmailDailyLimit: true,
          botEmailRepliesEnabled: true,
          botEmailOwnerApprovals: true,
          botEmailAllowedRecipients: true,
        } as const;
        const previous = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { ...select, email: true },
        });
        if (previous.email.toLowerCase() !== address.trim().toLowerCase())
          throw new Error("Account email changed while waiting; no policy change was applied");
        const policy =
          action === "status"
            ? previous
            : await tx.user.update({
                where: { id: userId },
                data:
                  action === "limit"
                    ? { botEmailDailyLimit: Number(value) }
                    : action === "approvals"
                      ? { botEmailOwnerApprovals: value === "on" }
                      : action === "replies"
                        ? { botEmailRepliesEnabled: value === "on" }
                        : {
                            botEmailAllowedRecipients:
                              action === "allow"
                                ? [
                                    ...new Set([
                                      ...previous.botEmailAllowedRecipients,
                                      recipient.data!,
                                    ]),
                                  ]
                                : previous.botEmailAllowedRecipients.filter(
                                    (address) => address !== recipient.data!,
                                  ),
                          },
                select,
              });
        if (action !== "status")
          await tx.securityEvent.create({
            data: {
              type: "bot_email.policy.changed",
              userId,
              metadata: {
                by: "operator",
                previousLimit: previous.botEmailDailyLimit,
                ...(action === "approvals"
                  ? {
                      previousApprovals: previous.botEmailOwnerApprovals,
                      approvals: policy.botEmailOwnerApprovals,
                    }
                  : {}),
                previousReplies: previous.botEmailRepliesEnabled,
                limit: policy.botEmailDailyLimit,
                replies: policy.botEmailRepliesEnabled,
                recipientCount: policy.botEmailAllowedRecipients.length,
                previousRecipientCount: previous.botEmailAllowedRecipients.length,
                change: action,
                changed:
                  previous.botEmailOwnerApprovals !== policy.botEmailOwnerApprovals ||
                  previous.botEmailDailyLimit !== policy.botEmailDailyLimit ||
                  previous.botEmailRepliesEnabled !== policy.botEmailRepliesEnabled ||
                  previous.botEmailAllowedRecipients.length !==
                    policy.botEmailAllowedRecipients.length,
                ...((action === "allow" || action === "deny") && recipient.success
                  ? { recipient: recipient.data }
                  : {}),
              },
            },
          });
        stdout += `Daily recipient allowance: ${policy.botEmailDailyLimit}\nExternal replies: ${policy.botEmailRepliesEnabled ? "on" : "off"}\nOwner approvals: ${policy.botEmailOwnerApprovals ? "on" : "off"}\nApproved recipients: ${policy.botEmailAllowedRecipients.length}\n`;
        if (action === "status")
          for (const approved of policy.botEmailAllowedRecipients) stdout += `${approved}\n`;
      }),
    );
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      status: 1,
      stdout: "",
      stderr: `${errorMessage(error)}\n`,
    };
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = await runBotEmailPolicy(process.argv.slice(2), process.env);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) process.exitCode = result.status;
}
