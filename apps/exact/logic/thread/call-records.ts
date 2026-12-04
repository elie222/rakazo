import { bestEffort } from "@rakazo/logging/best-effort";
import * as z from "zod";
import type { Storage } from "../../app.contract.d.ts";
import { Refusal } from "../api/client.ts";
import { DICTATION_CACHE } from "./dictation-cache.ts";

const CALLS = "app:/data/voice-calls";
const CALL_CLIPS = `${DICTATION_CACHE}/calls`;
const CALL_ID = /^[a-f0-9-]{36}$/;
const MISSED_PRESENCE_MS = 120_000;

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
const presenceFile = (id: string) => `${CALLS}/${id}.seen`;

export function callRecordingFolder(id: string): string | undefined {
  if (CALL_ID.test(id)) return `${CALL_CLIPS}/${id}`;
}

export function callRecordingOwner(path: string): string | undefined {
  if (!path.startsWith(`${CALL_CLIPS}/`)) return undefined;
  return /^([a-f0-9-]{36})\/audio(?:\.[a-z0-9]+)?$/.exec(path.slice(CALL_CLIPS.length + 1))?.[1];
}

function missingFile(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "ENOENT";
}

async function readCallFile(storage: Storage, name: string): Promise<string | undefined> {
  try {
    return new TextDecoder().decode(await storage.fs.readFile(name));
  } catch (error) {
    if (missingFile(error)) return undefined;
    throw error;
  }
}

export async function readCallRecord(
  storage: Storage,
  id: string,
): Promise<CallRecord | undefined> {
  if (!CALL_ID.test(id)) return undefined;
  const stored = await readCallFile(storage, callFile(id));
  if (stored === undefined) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(stored);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Refusal("Could not read the saved call.");
  }
  const parsed = callRecordSchema.safeParse(record);
  if (parsed.data?.id !== id) throw new Refusal("Could not read the saved call.");
  return parsed.data;
}

export async function listCallRecords(storage: Storage): Promise<CallRecord[]> {
  await storage.fs.mkdir(CALLS);
  const names = (await storage.fs.readdir(CALLS)).filter((name) => name.endsWith(".json"));
  const records = await Promise.all(
    names.map((name) =>
      bestEffort("read an Exact voice call", readCallRecord(storage, name.slice(0, -5))),
    ),
  );
  return records.filter((record) => record !== undefined);
}

export async function callRecordIdsForOwner(storage: Storage, base: string, userId: string) {
  return (await listCallRecords(storage))
    .filter((call) => call.base === base && call.userId === userId)
    .map((call) => call.id);
}

export async function recordCallPresence(storage: Storage, call: CallRecord): Promise<void> {
  const name = presenceFile(call.id);
  await storage.fs.atomicWriteFile(name, new TextEncoder().encode(String(Date.now())));
  if (!(await readCallRecord(storage, call.id))) await removeCallFile(storage, name);
}

export async function abandonedCall(storage: Storage, call: CallRecord): Promise<boolean> {
  const name = presenceFile(call.id);
  const stored = await readCallFile(storage, name);
  let lastSeen = stored === undefined ? call.startedAt : Number(stored);
  if (!Number.isFinite(lastSeen) || lastSeen <= 0) {
    try {
      lastSeen = (await storage.fs.stat(name)).modifiedMs;
    } catch (error) {
      if (!missingFile(error)) throw error;
      lastSeen = call.startedAt;
    }
  }
  return Math.abs(Date.now() - lastSeen) >= MISSED_PRESENCE_MS;
}

export async function writeCallRecord(storage: Storage, record: CallRecord): Promise<void> {
  if (!CALL_ID.test(record.id)) throw new Refusal("Could not save the call.");
  await storage.fs.mkdir(CALLS);
  await storage.fs.atomicWriteFile(
    callFile(record.id),
    new TextEncoder().encode(JSON.stringify(record)),
  );
}

export async function removeCallRecord(storage: Storage, id: string): Promise<void> {
  const folder = callRecordingFolder(id);
  if (!folder) return;
  let files: string[] = [];
  try {
    files = await storage.fs.readdir(folder);
  } catch (error) {
    if (!missingFile(error)) throw error;
  }
  await Promise.all(files.map((file) => removeCallFile(storage, `${folder}/${file}`)));
  await removeCallFile(storage, folder);
  await removeCallFile(storage, callFile(id));
  await bestEffort("clear Exact voice call presence", removeCallFile(storage, presenceFile(id)));
}

async function removeCallFile(storage: Storage, name: string): Promise<void> {
  try {
    await storage.fs.rm(name);
  } catch (error) {
    if (!missingFile(error)) throw error;
  }
}
