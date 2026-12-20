import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { gunzipSync } from "node:zlib";
import type { CommandResponse } from "@boatdev/sdk";
import { parse } from "shell-quote";
import { DEFAULT_HOME_ARCHIVE_LIMITS, readHomeArchive } from "../../../storage/home-archive.js";
export interface FakeFile {
  content: Uint8Array;
  executable: boolean;
  /** Like a git pack: Boat's file API cannot overwrite it. */
  readOnly?: boolean;
}

export type InstallRestore = (
  parts: Uint8Array[],
  digest: string,
) => Promise<Partial<CommandResponse>>;
export async function emulateRestore(
  command: string,
  files: Map<string, FakeFile>,
  installRestore?: InstallRestore,
): Promise<Partial<CommandResponse>> {
  const [home, dir, count, digest] = parse(command).slice(-4).map(String);
  const parts: Uint8Array[] = [];
  for (let i = 0; i < Number(count); i++) {
    const file = files.get(`${dir}/${i}`);
    if (!file) return { exitCode: 1, stderr: `RKZH transfer 2 ${i}` };
    parts.push(file.content);
  }
  if (installRestore) {
    const result = await installRestore(parts, digest!);
    if (result.exitCode) return result;
  }
  const hash = createHash("sha256");
  async function* frames() {
    for (const part of parts) {
      const bytes = gunzipSync(part);
      hash.update(bytes);
      yield bytes;
    }
  }
  const restored = new Map<string, FakeFile>();
  await readHomeArchive(frames(), DEFAULT_HOME_ARCHIVE_LIMITS, {
    async directory() {},
    async file(name, mode, body) {
      restored.set(`${home}/${name}`, {
        content: await buffer(body),
        executable: Boolean(mode & 0o100),
      });
    },
  });
  if (hash.digest("hex") !== digest) return { exitCode: 1, stderr: "RKZH verify 0 0" };
  for (const path of files.keys()) if (path.startsWith(`${home}/`)) files.delete(path);
  for (const [name, file] of restored) files.set(name, file);
  return {};
}
