import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Readable, Writable } from "node:stream";
import type { Row } from "./transfer-selection.js";
import { parseRow, TransferError } from "./transfer-selection.js";

/**
 * A bundle is one line of JSON per record, so it streams through ssh: a header, rows in batches,
 * stored files in chunks, and an end record with the counts that check nothing was cut off.
 * Sealed values in it open only with the destination's keys.
 */
export const BUNDLE_FORMAT = "autobots-space-transfer/1";

export type FollowUps = Record<string, string[]>;

export type BundleHeader = {
  kind: "header";
  format: string;
  schema: string;
  spaceIds: string[];
  /** A value sealed with the destination's `ENCRYPTION_KEY`, which import opens first. */
  keyCheck: string;
  createdAt: string;
  /** Exported while the Spaces kept working, to practice on: it carries no receipt. */
  rehearsal?: true;
};

export type BundleEnd = {
  kind: "end";
  rows: Record<string, number>;
  objects: number;
  /** The rows and files `delete-source` removes, as the source held them; none in a rehearsal. */
  receipt?: string;
  followUps: FollowUps;
};

const ROWS_PREFIX = '{"kind":"rows","table":';
const CHUNK_BYTES = 1024 * 1024;
const BATCH_BYTES = 4 * 1024 * 1024;

export class BundleWriter {
  private batch: { table: string; rows: string[]; bytes: number } | null = null;
  readonly rows: Record<string, number> = {};
  objects = 0;

  constructor(private readonly out: Writable) {}

  private async line(text: string) {
    if (!this.out.write(`${text}\n`)) await once(this.out, "drain");
  }

  header(header: Omit<BundleHeader, "kind" | "format">) {
    return this.line(JSON.stringify({ kind: "header", format: BUNDLE_FORMAT, ...header }));
  }

  /** Queues a row already rendered as JSON; rows of one table go out in batches. */
  async row(table: string, json: string) {
    if (this.batch && (this.batch.table !== table || this.batch.bytes > BATCH_BYTES))
      await this.flush();
    this.batch ??= { table, rows: [], bytes: 0 };
    this.batch.rows.push(json);
    this.batch.bytes += json.length;
    this.rows[table] = (this.rows[table] ?? 0) + 1;
  }

  async flush() {
    if (!this.batch) return;
    const { table, rows } = this.batch;
    this.batch = null;
    await this.line(`${ROWS_PREFIX}${JSON.stringify(table)},"rows":[${rows.join(",")}]}`);
  }

  async object(key: string, body: AsyncIterable<Uint8Array>) {
    await this.flush();
    await this.line(JSON.stringify({ kind: "object", key }));
    const hash = createHash("sha256");
    let size = 0;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    const send = async () => {
      if (!pendingBytes) return;
      const data = Buffer.concat(pending);
      pending = [];
      pendingBytes = 0;
      await this.line(JSON.stringify({ kind: "chunk", data: data.toString("base64") }));
    };
    for await (const part of body) {
      const bytes = Buffer.from(part);
      hash.update(bytes);
      size += bytes.length;
      pending.push(bytes);
      pendingBytes += bytes.length;
      if (pendingBytes >= CHUNK_BYTES) await send();
    }
    await send();
    await this.line(JSON.stringify({ kind: "object-end", size, sha256: hash.digest("hex") }));
    this.objects++;
  }

  async end(end: Omit<BundleEnd, "kind" | "rows" | "objects">) {
    await this.flush();
    await this.line(
      JSON.stringify({ kind: "end", rows: this.rows, objects: this.objects, ...end }),
    );
  }
}

export type BundleRecord =
  | BundleHeader
  | { kind: "rows"; table: string; rows: Row[] }
  | { kind: "object"; key: string; body: AsyncIterable<Uint8Array> }
  | BundleEnd;

/**
 * Reads a bundle record by record. An object's body must be read to its end before the next
 * record; it fails before its last bytes when they do not match what the source sent.
 */
export async function* readBundle(input: Readable): AsyncGenerator<BundleRecord> {
  yield* readRecords(splitLines(input)[Symbol.asyncIterator]());
}

/**
 * The input's lines, ended by "\n" only. It takes one chunk at a time, so while a stored file
 * uploads the input waits; readline would queue up to a thousand 1 MB chunk lines meanwhile.
 */
async function* splitLines(input: Readable): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  for await (const chunk of input) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    let start = 0;
    for (let end = data.indexOf(10); end !== -1; end = data.indexOf(10, start)) {
      parts.push(data.subarray(start, end));
      yield Buffer.concat(parts).toString("utf8");
      parts = [];
      start = end + 1;
    }
    if (start < data.length) parts.push(data.subarray(start));
  }
  if (parts.length) yield Buffer.concat(parts).toString("utf8");
}

async function* readRecords(lines: AsyncIterator<string>): AsyncGenerator<BundleRecord> {
  const next = async (): Promise<Record<string, unknown> | null> => {
    const line = await lines.next();
    if (line.done) return null;
    try {
      // Only rows keep their numbers' exact text; counts and sizes are plain numbers.
      return line.value.startsWith(ROWS_PREFIX) ? parseRow(line.value) : JSON.parse(line.value);
    } catch {
      throw new TransferError("The bundle has a line that is not JSON; was it cut off?");
    }
  };
  const header = await next();
  if (header?.kind !== "header" || header.format !== BUNDLE_FORMAT)
    throw new TransferError("The input is not a space-transfer bundle of this version");
  yield header as BundleHeader;
  let ended = false;
  for (;;) {
    const record = await next();
    if (!record) {
      if (!ended) throw new TransferError("The bundle ended early: export did not finish");
      return;
    }
    if (ended) throw new TransferError("The bundle continues after its end record");
    if (record.kind === "rows") {
      yield record as { kind: "rows"; table: string; rows: Row[] };
    } else if (record.kind === "object") {
      let consumed = false;
      const body = async function* () {
        const hash = createHash("sha256");
        let size = 0;
        let held: Buffer | null = null;
        for (;;) {
          const part = await next();
          if (part?.kind === "chunk") {
            if (held) yield held;
            held = Buffer.from(String(part.data), "base64");
            hash.update(held);
            size += held.length;
            continue;
          }
          if (
            part?.kind !== "object-end" ||
            part.size !== size ||
            part.sha256 !== hash.digest("hex")
          )
            throw new TransferError(`Stored file ${String(record.key)} arrived damaged`);
          if (held) yield held;
          consumed = true;
          return;
        }
      };
      yield { kind: "object", key: String(record.key), body: body() };
      if (!consumed) throw new TransferError("A stored file was not read to its end");
    } else if (record.kind === "end") {
      ended = true;
      yield record as unknown as BundleEnd;
    } else {
      throw new TransferError(`Unexpected bundle record ${String(record.kind)}`);
    }
  }
}
