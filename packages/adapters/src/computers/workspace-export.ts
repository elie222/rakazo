import { createHash } from "node:crypto";
import { link, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type {
  AgentHomeStore,
  PortableFile,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import { bestEffort } from "@rakazo/logging";
import type { LocalAgentHomeStore } from "../storage/home.js";
import { openContained } from "../storage/home-archive.js";
import { WORKSPACE_SAVE_LIMITS } from "../storage/workspace-save-policy.js";
import { stagingPeers, workspaceStaging } from "../storage/workspace-staging.js";
import { normalizeWorkspacePath } from "./screens/computer-support.js";

type Hint = { name: string; bytes: number; digest: string };
const MAX_HINTS = 8;
const MIN_FILE_BYTES = 16 * 1024 ** 2;
const CACHE_BYTES = 1024 ** 3;
const MAX_CACHE_FILES = CACHE_BYTES / MIN_FILE_BYTES;
const recent = new WeakMap<LocalAgentHomeStore, Map<string, Hint[]>>();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const cached = new WeakMap<
  AgentHomeStore,
  { hints: Hint[]; selected: Hint[]; root: string; remove: () => Promise<void> }
>();

export async function exportStaging(
  home: AgentHomeStore,
  directory: string,
  maxBytes: number,
  measure?: (directory: string) => Promise<number>,
) {
  const peers = stagingPeers(directory);
  const disk = await workspaceStaging(directory, measure, peers);
  const cache = cached.get(home);
  if (!cache || disk.available >= maxBytes) return disk;
  // Removing the links also releases a staging peer's outstanding write allowance.
  await cache.remove();
  return workspaceStaging(directory, measure, peers);
}

export function selectCachedFiles(hints: Hint[], available: number, maxBytes: number) {
  // Staging has already accounted for the reserve and concurrent writers.
  // Leave a full export free, even if all the retained files change next time.
  const budget = Math.min(CACHE_BYTES, available - maxBytes);
  // Eight candidates give at most 256 combinations. Prefer the most reusable bytes.
  const choices: { bytes: number; files: Hint[] }[] = [{ bytes: 0, files: [] }];
  for (const hint of hints.slice(0, MAX_HINTS)) {
    for (const choice of choices.slice()) {
      const bytes = choice.bytes + hint.bytes;
      if (bytes <= budget) choices.push({ bytes, files: [...choice.files, hint] });
    }
  }
  // Fill gaps with smaller files without expanding the subset search.
  for (const hint of hints.slice(MAX_HINTS, MAX_CACHE_FILES)) {
    for (const choice of choices) {
      if (choice.bytes + hint.bytes > budget) continue;
      choice.bytes += hint.bytes;
      choice.files.push(hint);
    }
  }
  return choices.reduce((best, choice) => {
    if (choice.bytes === best.bytes) return choice.files.length < best.files.length ? choice : best;
    return choice.bytes > best.bytes ? choice : best;
  }).files;
}

// Object-backed saves discard staging. Keep one short-lived set of links per pilot
// store, outside the live home. The staging sweep also handles worker crashes.
async function retain(
  home: LocalAgentHomeStore,
  source: string,
  hints: Hint[],
  candidates: Hint[],
) {
  if (!hints.length) return cached.get(home)?.remove();
  const disk = await workspaceStaging(source, undefined, stagingPeers(source));
  const selected = selectCachedFiles(
    candidates,
    disk.available,
    home.saveLimits?.maxBytes ?? WORKSPACE_SAVE_LIMITS.maxBytes,
  );
  if (!selected.length) return cached.get(home)?.remove();
  const dir = await home.createStaging();
  try {
    const root = await realpath(dir.path);
    for (const h of selected) {
      const file = path.join(source, h.name);
      if ((await stat(file)).size !== h.bytes) continue;
      await link(file, path.join(root, sha(h.name)));
    }
    const previous = cached.get(home);
    const remove = async () => {
      clearTimeout(timer);
      if (cached.get(home)?.root === root) cached.delete(home);
      await bestEffort("remove cached workspace files", dir.remove());
    };
    const timer = setTimeout(() => void remove(), 10 * 60_000);
    timer.unref();
    cached.set(home, { hints, selected, root, remove });
    await previous?.remove();
  } catch (error) {
    await dir.remove();
    throw error;
  }
}

export class ExportCacheMiss extends Error {}

// Hints are only an optimization. Both the guest and the local copy must still
// prove their contents, even when a previous checkpoint ran on this worker.
export class WorkspaceExport {
  static readonly plans = new WeakMap<WorkspaceExportLimits, WorkspaceExport>();
  readonly candidates = new Map<string, Hint>();
  private readonly next: Hint[] = [];
  private enabled = false;
  reusedBytes = 0;
  private tracked = 0;
  private checksum = 0;

  summary(counts: { files: number; bytes: number }) {
    return this.tracked === counts.files ? { ...counts, checksum: this.checksum } : counts;
  }

  constructor(
    limits: WorkspaceExportLimits,
    private readonly home: LocalAgentHomeStore,
    private readonly key: string,
    private readonly providerRef: string,
    private readonly reuse = true,
  ) {
    WorkspaceExport.plans.set(limits, this);
  }

  private get scope() {
    return JSON.stringify([this.key, this.providerRef]);
  }

  private cacheRoot?: string;

  private async *roots(signal: AbortSignal) {
    if (this.cacheRoot) yield this.cacheRoot;
    else yield* this.home.exportRoot(this.key, signal, true);
  }

  private open(root: string, hint: Hint) {
    return openContained(root, path.join(root, this.cacheRoot ? sha(hint.name) : hint.name));
  }

  async prepare(signal: AbortSignal) {
    this.enabled = true;
    // A full retry can seed the next save, but must never consult the failed cache.
    if (!this.reuse) return;
    const hints = recent.get(this.home)?.get(this.scope);
    if (!hints) return;
    const cache = cached.get(this.home);
    const retained = cache?.hints === hints ? cache : undefined;
    this.cacheRoot = retained?.root;
    try {
      for await (const root of this.roots(signal)) {
        for (const hint of retained?.selected ?? hints) {
          const handle = await this.open(root, hint);
          if (!handle) continue;
          try {
            if ((await handle.stat()).size === hint.bytes)
              this.candidates.set(sha(hint.name), hint);
          } finally {
            await handle.close();
          }
        }
      }
    } catch {
      signal.throwIfAborted();
      this.candidates.clear();
    }
  }

  get proofs() {
    return Object.fromEntries(
      Array.from(this.candidates, ([id, h]) => [id, [h.bytes, sha(h.digest)]]),
    );
  }

  private include(digest: string, executable: boolean) {
    // Recovered files can arrive out of order. A collision only costs a full comparison.
    this.checksum += 2 * Number.parseInt(digest.slice(0, 8), 16) + Number(executable);
    this.tracked++;
  }

  // The guest reports the current executable bit separately, so a mode change
  // still changes the summary without invalidating a verified copy of the bytes.
  private fileHash(name: string) {
    return createHash("sha256").update(name).update("\x00");
  }

  observe(file: PortableFile | StreamedPortableFile) {
    if ("body" in file) return { ...file, body: this.track(file) };
    this.include(
      this.fileHash(normalizeWorkspacePath(file.path)).update(file.content).digest("hex"),
      !!file.executable,
    );
    return file;
  }

  async *track(file: StreamedPortableFile, expected?: Hint) {
    const name = normalizeWorkspacePath(file.path);
    const executable = !!file.executable;
    const hash = this.fileHash(name);
    let bytes = 0;
    try {
      for await (const chunk of file.body) {
        bytes += chunk.length;
        hash.update(chunk);
        yield chunk;
      }
    } catch (error) {
      if (expected) throw new ExportCacheMiss("Cached file read failed", { cause: error });
      throw error;
    }
    const digest = hash.digest("hex");
    if (expected && digest !== expected.digest) throw new ExportCacheMiss();
    this.include(digest, executable);
    if (bytes < MIN_FILE_BYTES || name !== file.path || name.length > 4096) return;
    this.next.push({ name, bytes, digest });
    this.next.sort((a, b) => b.bytes - a.bytes);
    if (this.next.length > MAX_CACHE_FILES) this.next.pop();
  }

  async *recover(stdout: string, signal: AbortSignal): AsyncGenerator<StreamedPortableFile> {
    const report = stdout.trim();
    if (!/^RKZ2( [a-f0-9]{64}:[01])* END$/.test(report)) throw new ExportCacheMiss();
    const entries = report.split(" ").slice(1, -1);
    if (!entries.length) return;
    try {
      for await (const root of this.roots(signal)) {
        for (const entry of entries) {
          const id = entry.slice(0, 64);
          const hint = this.candidates.get(id);
          if (!hint) throw new ExportCacheMiss();
          this.candidates.delete(id);
          const handle = await this.open(root, hint);
          if (!handle) throw new ExportCacheMiss();
          try {
            if ((await handle.stat()).size !== hint.bytes) throw new ExportCacheMiss();
            const file = {
              path: hint.name,
              executable: entry.endsWith(":1"),
              body: handle.createReadStream({ autoClose: false, signal }),
            };
            yield { ...file, body: this.track(file, hint) };
            this.reusedBytes += hint.bytes;
          } finally {
            await handle.close();
          }
        }
        return;
      }
    } catch (error) {
      signal.throwIfAborted();
      throw new ExportCacheMiss("Cached export unavailable", { cause: error });
    }
    throw new ExportCacheMiss();
  }

  async invalidate() {
    const cache = cached.get(this.home);
    if (cache && cache.root === this.cacheRoot) await cache.remove();
    recent.get(this.home)?.delete(this.scope);
  }

  async remember(source?: string) {
    if (!this.enabled) return;
    const entries = recent.get(this.home) ?? new Map<string, Hint[]>();
    recent.set(this.home, entries);
    entries.delete(this.scope);
    if (entries.size >= 128) entries.delete(entries.keys().next().value!);
    // Only the single retained staging directory can use the larger candidate set.
    const hints = this.next.slice(0, MAX_HINTS);
    if (hints.length) entries.set(this.scope, hints);
    if (source)
      await bestEffort("retain workspace files", retain(this.home, source, hints, this.next));
  }
}
