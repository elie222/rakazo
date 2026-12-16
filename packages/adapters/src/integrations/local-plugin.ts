import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { fileHandlePath } from "../storage/file-handle-path.js";
import { MAX_TREE_ENTRIES, parsePluginDirectory, readPluginTree } from "./plugin-connectors.js";
import type { PluginTreeEntry } from "./plugin-source.js";
import { safePath } from "./plugin-source.js";

const metadata = new Set([
  ".claude-plugin",
  ".cursor-plugin",
  ".codex-plugin",
  ".grok-plugin",
  ".agents",
]);

/** Only the operator CLI supplies a directory. Never resolve a client-supplied plugin URL here. */
export async function readLocalPlugin(directory: string, signal?: AbortSignal) {
  if (!(await lstat(directory)).isDirectory()) throw new Error("Choose a regular plugin directory");
  const root = await realpath(directory);
  const entries: PluginTreeEntry[] = [];
  let count = 0;
  async function visit(prefix: string) {
    const folder = path.join(root, prefix);
    if ((await realpath(folder)) !== folder)
      throw new Error("Plugin directory changed during import");
    for await (const entry of await opendir(folder)) {
      signal?.throwIfAborted();
      if (++count > MAX_TREE_ENTRIES) throw new Error("Plugin directory has too many files");
      if (
        entry.name === "node_modules" ||
        (entry.name.startsWith(".") && (prefix || !metadata.has(entry.name)))
      )
        continue;
      const relative = safePath(prefix ? `${prefix}/${entry.name}` : entry.name);
      if (entry.isDirectory()) {
        await visit(relative);
        continue;
      }
      if (!entry.isFile())
        throw new Error(`Links and special files are not supported: ${relative}`);
      const info = await lstat(path.join(root, relative));
      if (!info.isFile() || info.nlink !== 1)
        throw new Error(`Expected a regular file without hard links: ${relative}`);
      entries.push({ path: relative, type: "blob", mode: "100644", size: info.size });
    }
  }
  await visit("");

  const files = await readPluginTree(entries, "", async (relative, limit) => {
    const file = path.join(root, relative);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      // Check the opened object too. A parent directory can change after enumeration.
      const info = await handle.stat();
      if (!info.isFile() || info.nlink !== 1 || (await fileHandlePath(handle.fd)) !== file) {
        throw new Error("Plugin file changed during import");
      }
      const bytes = await buffer(handle.createReadStream({ end: limit, autoClose: false, signal }));
      if (bytes.length > limit) throw new Error("Plugin file is too large");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (bytes.some((byte) => byte <= 3)) throw new Error(`Invalid text file: ${relative}`);
      return text;
    } finally {
      await handle.close();
    }
  });
  const resolvedSha = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 40);
  return parsePluginDirectory({ files, resolvedSha, fallbackName: path.basename(root) });
}
