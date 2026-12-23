import type { MailActor, SecretStore } from "@rakazo/adapter-kit";
import type { ConnectImapAccountInput } from "@rakazo/contracts";
import {
  BotSecretAuth,
  decodeLoginSecret,
  encodeLoginSecret,
  sameLoginFieldLabel,
} from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { createRowId } from "@rakazo/db";
import { persistPreparedSecret } from "../../../secrets/secret-persistence.js";
import { prepareBotSecret } from "../../../secrets/vault/vault-save.js";
import { openVaultValue } from "../../../secrets/vault/vault-values.js";
import { withImap } from "./imap-connection.js";
import { smtpTransport } from "./imap-smtp.js";

const accountFields = { id: true, address: true, host: true, smtpHost: true } as const;
export type ImapDeps = { prisma: PrismaClient; secrets: SecretStore };

export function listImapAccounts(deps: ImapDeps, actor: MailActor) {
  return deps.prisma.externalMailAccount.findMany({
    where: actor,
    select: accountFields,
    orderBy: { address: "asc" },
  });
}

export async function loadImapAccount(deps: ImapDeps, actor: MailActor, id: string) {
  const row = await deps.prisma.externalMailAccount.findFirst({
    where: { ...actor, id },
    include: { credential: true },
  });
  if (!row) throw new ClientError("NOT_FOUND", "Mailbox not found");
  const credential = row.credential;
  // A Vault edit may update a password, but it must never silently change its destination.
  if (
    credential.userId !== actor.userId ||
    (credential.spaceId !== null && credential.spaceId !== actor.spaceId) ||
    credential.origin !== `https://${row.host}` ||
    BotSecretAuth.safeParse(credential.auth).data?.type !== "login"
  )
    throw new ClientError("BAD_REQUEST", "Reconnect this email account.");
  try {
    const login = decodeLoginSecret(
      await openVaultValue(deps.prisma, deps.secrets, credential, AbortSignal.timeout(10_000)),
    );
    const field = (label: string, hidden: boolean) =>
      login.fields.find(
        (value) => sameLoginFieldLabel(value.label, label) && value.hidden === hidden,
      )?.value;
    const username = field("Username", false);
    const password = field("Password", true);
    if (!username || !password) throw new Error("Missing login");
    return {
      id: row.id,
      address: row.address,
      host: row.host,
      smtpHost: row.smtpHost,
      username,
      password,
    };
  } catch {
    throw new ClientError("BAD_REQUEST", "Reconnect this email account.");
  }
}

async function verifyAccount(input: ConnectImapAccountInput) {
  await withImap(input, async (client) => {
    await client.status("INBOX", { messages: true });
  });
  if (input.smtpHost) {
    const smtp = await smtpTransport({ ...input, host: input.smtpHost });
    try {
      await smtp.verify();
    } catch {
      throw new ClientError("BAD_REQUEST", "Could not verify the SMTP login.");
    } finally {
      smtp.close();
    }
  }
}

export async function connectImapAccount(
  deps: ImapDeps,
  actor: MailActor,
  input: ConnectImapAccountInput,
  verify = verifyAccount,
) {
  const { prisma, secrets } = deps;
  const address = input.address.toLowerCase();
  if (await prisma.externalMailAccount.count({ where: { ...actor, address } }))
    throw new ClientError("CONFLICT", "This email account is already connected.");
  if ((await prisma.externalMailAccount.count({ where: actor })) >= 10)
    throw new ClientError("BAD_REQUEST", "Connect at most 10 external email accounts.");
  await verify(input);
  const id = `imap-${createRowId()}`;
  const prepared = await prepareBotSecret({
    prisma,
    secretStore: secrets,
    scope: actor,
    destination: { name: id, auth: { type: "login" }, origin: `https://${input.host}` },
    plaintext: encodeLoginSecret({
      fields: [
        { label: "Username", value: input.username, hidden: false },
        { label: "Password", value: input.password, hidden: true },
      ],
    }),
    title: address,
    note: "External mail account. Managed in Integrations.",
    policy: "off",
    createOnly: true,
  });
  return persistPreparedSecret(prisma, secrets, prepared, () =>
    prisma.$transaction(async (tx) => {
      await prepared.store(tx);
      if ((await tx.externalMailAccount.count({ where: actor })) >= 10)
        throw new ClientError("BAD_REQUEST", "Connect at most 10 external email accounts.");
      return tx.externalMailAccount.create({
        data: {
          ...actor,
          id,
          credentialId: prepared.id,
          address,
          host: input.host,
          smtpHost: input.smtpHost ?? null,
        },
        select: accountFields,
      });
    }),
  );
}

export async function disconnectImapAccount(deps: ImapDeps, actor: MailActor, id: string) {
  const row = await deps.prisma.externalMailAccount.findFirst({
    where: { ...actor, id },
    select: { credentialId: true },
  });
  if (!row) throw new ClientError("NOT_FOUND", "Mailbox not found");
  // Deleting the Vault login also disconnects the account via its FK. The established secret
  // persistence extension performs remote secret cleanup.
  await deps.prisma.vaultCredential.deleteMany({
    where: {
      id: row.credentialId,
      userId: actor.userId,
      OR: [{ spaceId: null }, { spaceId: actor.spaceId }],
    },
  });
}
