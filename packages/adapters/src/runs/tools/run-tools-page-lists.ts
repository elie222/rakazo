import type { PageCollectionBinding } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { readCollectionFields, requireVisibleCollection } from "@rakazo/db";
import { pageCollectionBindings } from "@rakazo/page-kit/compile";
import type { RunContext } from "../assembly/run-context.js";
import { collectionActorOf } from "./run-tools-collections.js";

async function visibleList(ctx: RunContext, binding: PageCollectionBinding) {
  try {
    return await requireVisibleCollection(
      ctx.deps.prisma,
      collectionActorOf(ctx),
      binding.collection,
    );
  } catch (error) {
    if (error instanceof ClientError) return null;
    throw error;
  }
}

/** Why a page may not connect to the lists it declares; it may only show what its bot can see. */
export async function pageListProblem(
  ctx: RunContext,
  source: string,
): Promise<string | undefined> {
  for (const [id, binding] of Object.entries(pageCollectionBindings(source))) {
    const list = await visibleList(ctx, binding);
    if (!list) return `Source "${id}": no list with id ${binding.collection} is available here.`;
    const fields = readCollectionFields(list.id, list.fields);
    const unknown = binding.fields?.filter((name) => !fields.some((field) => field.id === name));
    if (unknown?.length)
      return `Source "${id}": the list has no field ${unknown.join(", ")}. Its fields: ${fields.map((field) => field.id).join(", ")}.`;
    if (binding.allow?.length && ctx.privateMemberUserId !== null && list.memberUserId === null)
      return `Source "${id}": a page made in a private chat can only read the Space's lists, so leave allow out.`;
  }
  return undefined;
}

function described(binding: PageCollectionBinding | undefined, name: string): string | undefined {
  if (!binding) return undefined;
  const fields = binding.fields ? binding.fields.join(", ") : "all fields";
  const allow = binding.allow?.length
    ? `; readers who can edit may ${binding.allow.join(", ")}`
    : "";
  return `List ${name}: ${fields}${allow}`;
}

/** The approval card's lines for a shared page whose connected lists would change. */
export async function listAccessLines(
  ctx: RunContext,
  current: string,
  proposed: string,
): Promise<string[]> {
  const read = (source: string) => {
    try {
      return pageCollectionBindings(source);
    } catch {
      return {};
    }
  };
  const before = read(current);
  const after = read(proposed);
  const lines: string[] = [];
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const binding = after[id] ?? before[id]!;
    const name = (await visibleList(ctx, binding))?.name ?? id;
    const old = described(before[id], name);
    const next = described(after[id], name);
    if (old === next && before[id]?.collection === after[id]?.collection) continue;
    if (old) lines.push(`- ${old}`);
    if (next) lines.push(`+ ${next}`);
  }
  return lines;
}
