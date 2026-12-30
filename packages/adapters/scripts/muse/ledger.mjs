import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const digest = (value) => createHash("sha256").update(value).digest("hex");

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
      INSERT INTO operation (key, text_digest, status) VALUES (?, ?, 'reserved')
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
    const deny = db.prepare(`
      UPDATE operation SET status = 'denied' WHERE key = ? AND status = 'reserved'
    `);

    return {
      reserve({ binding, operationId, text }) {
        const key = digest(JSON.stringify([binding, operationId]));
        const textDigest = digest(text);
        if (insert.run(key, textDigest).changes === 0) {
          const existing = read.get(key);
          if (existing.text_digest !== textDigest) return { status: "conflict" };
          if (existing.status === "completed" || existing.status === "denied") {
            return { status: existing.status };
          }
          return { status: "uncertain" };
        }

        return {
          status: "reserved",
          releaseUnsent() {
            return release.run(key).changes === 1;
          },
          markSent(pendingMessageId) {
            if (sent.run(digest(pendingMessageId), key).changes !== 1) {
              throw new Error("Muse delivery has already recorded a pending message.");
            }
          },
          complete() {
            if (complete.run(key).changes !== 1) {
              throw new Error("Muse delivery has no recorded pending message.");
            }
          },
          deny() {
            return deny.run(key).changes === 1;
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
