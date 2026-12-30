import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@rakazo/core/node/opaque-token";

export function openMuseLedger(dataDir) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, "muse-operations.sqlite"));
  try {
    db.exec(`
      PRAGMA synchronous = EXTRA;
      CREATE TABLE IF NOT EXISTS operation (
        key TEXT PRIMARY KEY,
        text_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('reserved', 'sent', 'completed', 'denied')),
        pending_id_digest TEXT
      ) STRICT;
    `);
    const insert = db.prepare(`
      INSERT INTO operation (key, text_digest, status) VALUES (?, ?, ?)
      ON CONFLICT (key) DO NOTHING
    `);
    const read = db.prepare("SELECT text_digest, status FROM operation WHERE key = ?");
    const release = db.prepare("DELETE FROM operation WHERE key = ? AND status = 'reserved'");
    const sent = db.prepare(`
      UPDATE operation SET status = 'sent', pending_id_digest = ?
      WHERE key = ? AND status = 'reserved'
    `);
    const complete = db.prepare(`
      UPDATE operation SET status = 'completed' WHERE key = ? AND status = 'sent'
    `);
    const operationKey = ({ binding, operationId }) =>
      sha256Hex(JSON.stringify([binding, operationId]));
    function readStatus(key, textDigest) {
      const existing = read.get(key);
      if (!existing) return;
      if (existing.text_digest !== textDigest) return "conflict";
      if (existing.status === "sent") return "dispatched";
      if (existing.status === "reserved") return "uncertain";
      return existing.status;
    }

    return {
      status(request) {
        return readStatus(operationKey(request), sha256Hex(request.text));
      },
      recordDenial(request) {
        const key = operationKey(request);
        const textDigest = sha256Hex(request.text);
        if (insert.run(key, textDigest, "denied").changes === 1) return "denied";
        return readStatus(key, textDigest);
      },
      reserve(request) {
        const key = operationKey(request);
        const textDigest = sha256Hex(request.text);
        if (insert.run(key, textDigest, "reserved").changes === 0)
          return { status: readStatus(key, textDigest) };

        return {
          status: "reserved",
          releaseUnsent() {
            return release.run(key).changes === 1;
          },
          markSent(pendingMessageId) {
            if (sent.run(sha256Hex(pendingMessageId), key).changes !== 1) {
              throw new Error("Muse delivery has already recorded a pending message.");
            }
          },
          complete() {
            if (complete.run(key).changes !== 1) {
              throw new Error("Muse delivery has no recorded pending message.");
            }
          },
        };
      },
      close() {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
