import { createHash } from "node:crypto";
import path from "node:path";
import type {
  PortableFile,
  StreamedPortableFile,
  WorkspaceExportLimits,
} from "@rakazo/adapter-kit";
import type { LocalAgentHomeStore } from "../storage/home.js";
import { openContained } from "../storage/home-archive.js";
import { normalizeWorkspacePath } from "./screens/computer-support.js";

type Hint = { name: string; bytes: number; executable: boolean; digest: string };
const recent = new WeakMap<LocalAgentHomeStore, Map<string, Hint[]>>();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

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
  ) {
    WorkspaceExport.plans.set(limits, this);
  }

  private get scope() {
    return JSON.stringify([this.key, this.providerRef]);
  }

  async prepare(signal: AbortSignal) {
    this.enabled = true;
    const hints = recent.get(this.home)?.get(this.scope);
    if (!hints) return;
    try {
      for await (const root of this.home.exportRoot(this.key, signal, true)) {
        for (const hint of hints) {
          const handle = await openContained(root, path.join(root, hint.name));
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

  private include(digest: string) {
    // Recovered files can arrive out of order. A collision only costs a full comparison.
    this.checksum += Number.parseInt(digest.slice(0, 8), 16);
    this.tracked++;
  }

  private fileHash(name: string, executable: boolean) {
    return createHash("sha256")
      .update(name)
      .update(executable ? "\x001" : "\x000");
  }

  observe(file: PortableFile | StreamedPortableFile) {
    if ("body" in file) return { ...file, body: this.track(file) };
    this.include(
      this.fileHash(normalizeWorkspacePath(file.path), !!file.executable)
        .update(file.content)
        .digest("hex"),
    );
    return file;
  }

  async *track(file: StreamedPortableFile, expected?: Hint) {
    const name = normalizeWorkspacePath(file.path);
    const executable = !!file.executable;
    const hash = this.fileHash(name, executable);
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
    this.include(digest);
    if (bytes < 16 * 1024 ** 2 || name !== file.path || name.length > 4096) return;
    this.next.push({ name, bytes, digest, executable });
    this.next.sort((a, b) => b.bytes - a.bytes);
    if (this.next.length > 8) this.next.pop();
  }

  async *recover(stdout: string, signal: AbortSignal): AsyncGenerator<StreamedPortableFile> {
    const report = stdout.trim();
    if (!/^RKZ1( [a-f0-9]{64})* END$/.test(report)) throw new ExportCacheMiss();
    const ids = report.split(" ").slice(1, -1);
    if (!ids.length) return;
    try {
      for await (const root of this.home.exportRoot(this.key, signal, true)) {
        for (const id of ids) {
          const hint = this.candidates.get(id);
          if (!hint) throw new ExportCacheMiss();
          this.candidates.delete(id);
          const handle = await openContained(root, path.join(root, hint.name));
          if (!handle) throw new ExportCacheMiss();
          try {
            if ((await handle.stat()).size !== hint.bytes) throw new ExportCacheMiss();
            const file = {
              path: hint.name,
              executable: hint.executable,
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

  invalidate() {
    recent.get(this.home)?.delete(this.scope);
  }

  remember() {
    if (!this.enabled) return;
    const entries = recent.get(this.home) ?? new Map<string, Hint[]>();
    recent.set(this.home, entries);
    entries.delete(this.scope);
    if (entries.size >= 128) entries.delete(entries.keys().next().value!);
    if (this.next.length) entries.set(this.scope, this.next);
  }
}
