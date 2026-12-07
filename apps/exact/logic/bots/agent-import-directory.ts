import {
  AGENT_IMPORT_MAX_FILE_LENGTH,
  AGENT_IMPORT_MAX_PATH_LENGTH,
} from "@rakazo/contracts/agent-import";
import type { AgentImportReader } from "@rakazo/core/agent-import";
import {
  AGENT_IMPORT_ARCHIVE_LIMITS,
  AgentImportArchiveError,
  isAgentImportFolderEntry,
} from "@rakazo/core/agent-import";
import type { Storage } from "../../app.contract.d.ts";
import { rethrowBake } from "../api/client.ts";

function safeName(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !/[/\\\0]/.test(name);
}

function unavailable(error: unknown): boolean {
  rethrowBake(error);
  return (error as { kind?: string } | null)?.kind === "Unavailable";
}

/** List the chosen folder's names and sizes. The shared import planner decides what to read. */
export async function readAgentImportDirectory(
  storage: Storage,
  folder: string,
): Promise<AgentImportReader> {
  const root = folder.split("/").at(-1) ?? "";
  if (!folder.startsWith("doc:/") || !safeName(root))
    throw new AgentImportArchiveError("unreadable");

  const files = new Map<string, { path: string; size?: number }>();
  const directories = [{ path: folder, relative: "" }];
  let listed = 0;
  while (directories.length) {
    const { path, relative } = directories.pop()!;
    let names: string[];
    try {
      names = await storage.fs.readdir(path);
    } catch (error) {
      if (path === folder || !unavailable(error)) throw error;
      continue;
    }
    for (const name of names) {
      if (!safeName(name)) continue;
      const child = { path: `${path}/${name}`, relative: relative ? `${relative}/${name}` : name };
      const listedPath = `${root}/${child.relative}`;
      if (
        listedPath.length > AGENT_IMPORT_MAX_PATH_LENGTH ||
        !isAgentImportFolderEntry(child.relative)
      )
        continue;
      if (++listed > AGENT_IMPORT_ARCHIVE_LIMITS.entries)
        throw new AgentImportArchiveError("too_large");
      const stat = await storage.fs.stat(child.path).catch((error: unknown) => {
        if (!unavailable(error)) throw error;
        // An inaccessible entry can still be listed. The host refuses it if the import needs it.
        return null;
      });
      if (!stat) {
        files.set(listedPath, { path: child.path });
        continue;
      }
      if (stat.isDirectory) directories.push(child);
      else if (stat.isFile) files.set(listedPath, { path: child.path, size: stat.size });
    }
  }

  let bytesRead = 0;
  const texts = new Map<string, Promise<string>>();
  return {
    paths: [...files.keys()].sort(),
    size: (path) => files.get(path)?.size,
    read: (path) => {
      const cached = texts.get(path);
      if (cached) return cached;
      const file = files.get(path);
      if (!file) throw new AgentImportArchiveError("unreadable");
      const reading = storage.fs.readFile(file.path).then((bytes) => {
        if (
          bytes.byteLength > AGENT_IMPORT_MAX_FILE_LENGTH * 4 ||
          bytesRead + bytes.byteLength > AGENT_IMPORT_ARCHIVE_LIMITS.readBytes
        ) {
          throw new AgentImportArchiveError("too_large");
        }
        bytesRead += bytes.byteLength;
        return new TextDecoder().decode(bytes);
      });
      reading.catch(() => texts.delete(path));
      texts.set(path, reading);
      return reading;
    },
  };
}
