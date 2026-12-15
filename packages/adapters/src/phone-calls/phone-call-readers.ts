import type { PhoneCallFact, PhoneCallLine } from "@rakazo/contracts";
import {
  PhoneCallFact as PhoneCallFactSchema,
  PhoneCallLine as PhoneCallLineSchema,
} from "@rakazo/contracts";
import { readJsonColumn } from "@rakazo/db";
import { z } from "zod";

const storedLine = PhoneCallLineSchema.extend({ batchId: z.string().optional() });

export function readStoredPhoneCallLines(call: { id: string; transcript: unknown }) {
  return readJsonColumn(
    z.array(storedLine),
    call.transcript,
    { table: "phone_calls", column: "transcript", id: call.id },
    { fallback: [] },
  );
}

export function readPhoneCallLines(call: { id: string; transcript: unknown }): PhoneCallLine[] {
  return readStoredPhoneCallLines(call).map(({ batchId: _batch, ...line }) => line);
}

export function readPhoneCallFacts(call: { id: string; facts: unknown }): PhoneCallFact[] {
  return readJsonColumn(
    z.array(PhoneCallFactSchema),
    call.facts,
    { table: "phone_calls", column: "facts", id: call.id },
    { fallback: [] },
  );
}
