import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Storage } from "../../app.contract.d.ts";
import { rethrowBake } from "../api/client.ts";

const CALLS = "app:/data/voice-calls";
const CALL_ID = /^[a-f0-9-]{36}$/;

const callRecordSchema = z.object({
  id: z.string().regex(CALL_ID),
  botId: z.string(),
  userId: z.string(),
  base: z.string(),
  space: z.string(),
  startedAt: z.number(),
});

export type CallRecord = z.infer<typeof callRecordSchema>;

const callFile = (id: string) => `${CALLS}/${id}.json`;

export async function keptCall(storage: Storage, id: string): Promise<CallRecord | undefined> {
  if (!CALL_ID.test(id)) return undefined;
  try {
    const record = JSON.parse(new TextDecoder().decode(await storage.fs.readFile(callFile(id))));
    const parsed = callRecordSchema.safeParse(record);
    return parsed.data?.id === id ? parsed.data : undefined;
  } catch (error) {
    rethrowBake(error);
    if ((error as { code?: string } | null)?.code !== "ENOENT") {
      console.warn("Could not read an Exact voice call.");
    }
    return undefined;
  }
}

export async function keptCalls(storage: Storage): Promise<CallRecord[]> {
  await storage.fs.mkdir(CALLS);
  const names = (await storage.fs.readdir(CALLS)).filter((name) => name.endsWith(".json"));
  const records = await Promise.all(names.map((name) => keptCall(storage, name.slice(0, -5))));
  return records.filter((record) => record !== undefined);
}

export async function keepCall(storage: Storage, record: CallRecord): Promise<void> {
  await storage.fs.mkdir(CALLS);
  await storage.fs.atomicWriteFile(
    callFile(record.id),
    new TextEncoder().encode(JSON.stringify(record)),
  );
}

export async function clearKeptCall(storage: Storage, id: string): Promise<void> {
  if (await keptCall(storage, id)) {
    await bestEffort("clear an Exact voice call", storage.fs.rm(callFile(id)));
  }
}
