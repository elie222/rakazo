import { z } from "zod";
import type { AdapterContext, ConnectedConnector } from "../types.js";
export const PersonalCheck = z.object({
  sourceId: z.string().min(1),
  revision: z.int().positive(),
  maintenance: z.boolean().optional(),
});

export interface InboxRequest {
  id: string;
  thread: string;
  received: number;
  text: string;
  sender?: string;
  subject?: string;
}
export interface PersonalInbox {
  identity: string;
  cursor: string;
  verifyAccess(): Promise<void>;
  deliveryProvider: string;
  deliveryKey(accountId: string, messageId: string): string;
  /** Persist the opaque cursor together with its thread IDs. Resume unfinished pages with it. */
  changes(cursor: string): Promise<{ threads: string[]; cursor: string; more?: boolean }>;
  /** A null result is confirmed silence. A failed read must throw. */
  latest(thread: string): Promise<InboxRequest | null>;
}
export interface PersonalAgenda {
  identity: string;
  collections: { id: string; name: string }[];
  busy(
    id: string,
    now: number,
  ): Promise<{ id: string; version: string; title: string; start: number; end: number }[]>;
}
export interface PersonalReader {
  kind(connection: ConnectedConnector): "inbox" | "agenda" | undefined;
  open(
    connection: ConnectedConnector,
    context: AdapterContext,
    authorize: () => Promise<void>,
  ): Promise<PersonalInbox | PersonalAgenda>;
}
