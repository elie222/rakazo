import type { PrismaClient } from "@rakazo/db";
import { z } from "zod";
import { AdminCommandError } from "./admin-command.js";

const USER_ID = /^[A-Za-z0-9_-]{1,128}$/;

export type AdminAccountTarget = { kind: "email"; email: string } | { kind: "id"; id: string };

export function adminEmail(address: string | undefined) {
  return z.email().safeParse(address?.trim()).data;
}

export function adminAccountTarget(value: string | undefined): AdminAccountTarget | undefined {
  const email = adminEmail(value);
  if (email) return { kind: "email", email };
  const id = value?.trim();
  if (id && USER_ID.test(id)) return { kind: "id", id };
  return undefined;
}

export async function findAdminAccount(prisma: PrismaClient, email: string) {
  const accounts = await prisma.user.findMany({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true, email: true },
    take: 2,
  });
  if (accounts.length !== 1 || !accounts[0])
    throw new AdminCommandError("No single account has that email");
  return accounts[0];
}

export async function findAdminAccountByTarget(prisma: PrismaClient, target: AdminAccountTarget) {
  if (target.kind === "email") return findAdminAccount(prisma, target.email);
  const account = await prisma.user.findUnique({
    where: { id: target.id },
    select: { id: true, email: true },
  });
  if (!account) throw new AdminCommandError("No account has that id");
  return account;
}
