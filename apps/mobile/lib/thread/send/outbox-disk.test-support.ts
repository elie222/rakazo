export const files = new Map<string, string>();
export const disk = {
  /** Every write throws, like a full device. */
  full: false,
  /**
   * Each `operation:path` step throws once; the path is a file name or its trailing segments, e.g.
   * `move:sends-v4.json` or `delete:cache/outbox`. Android-style moves that fall back to a copy:
   * `partial:<destination>` leaves part of the copy behind because its cleanup fails too, and
   * `keep-source:<source>` copies fully, then fails to delete the source. `partial-delete:<directory>`
   * deletes part of a directory, and `silent-create:<file>` returns without creating the file, as on iOS.
   * `skip:<directory>` makes a copy pass over that directory without an error, as Android does with
   * a directory it cannot list.
   */
  failAt: [] as string[],
};
function fails(operation: string, uri: string) {
  if (disk.full && operation === "write") return true;
  const step = disk.failAt.findIndex((s) => {
    const [op, path] = s.split(/:(.*)/);
    return op === operation && (uri === path || uri.endsWith(`/${path}`));
  });
  if (step < 0) return false;
  disk.failAt.splice(step, 1);
  return true;
}
export class Directory {
  uri: string;
  constructor(...parts: Array<string | { uri: string }>) {
    this.uri = parts.map((p) => (typeof p === "string" ? p : p.uri)).join("/");
  }
  get exists() {
    return [...files.keys()].some((p) => p.startsWith(`${this.uri}/`));
  }
  create() {}
  delete() {
    if (fails("delete", this.uri)) throw new Error("Delete failed");
    const paths = [...files.keys()].filter((path) => path.startsWith(`${this.uri}/`)).sort();
    const stop = fails("partial-delete", this.uri) ? paths.length / 2 : paths.length;
    for (const path of paths.slice(0, stop)) files.delete(path);
    if (stop < paths.length) throw new Error("Delete failed");
  }
  list() {
    const names = new Set(
      [...files.keys()]
        .filter((path) => path.startsWith(`${this.uri}/`))
        .map((path) => path.slice(this.uri.length + 1).split("/")[0]!),
    );
    return [...names].map((name) =>
      files.has(`${this.uri}/${name}`) ? new File(this, name) : new Directory(this, name),
    );
  }
  // Like the device, a directory lands inside an existing destination, and Android copies file
  // by file, so a copy can stop partway.
  copySync(destination: Directory) {
    const target = destination.exists
      ? `${destination.uri}/${this.uri.split("/").pop()}`
      : destination.uri;
    const all = [...files.keys()].filter((path) => path.startsWith(`${this.uri}/`)).sort();
    const skipped = [...new Set(all.map((path) => path.slice(0, path.lastIndexOf("/"))))].filter(
      (directory) => fails("skip", directory),
    );
    const paths = all.filter((path) => !skipped.some((d) => path.startsWith(`${d}/`)));
    const stop = fails("partial", destination.uri) ? paths.length / 2 : paths.length;
    for (const path of paths.slice(0, stop))
      files.set(target + path.slice(this.uri.length), files.get(path)!);
    if (stop < paths.length) throw new Error("Copy failed");
  }
}
export class File extends Directory {
  override get exists() {
    return files.has(this.uri);
  }
  get size() {
    return Buffer.byteLength(files.get(this.uri) ?? "");
  }
  async base64() {
    return files.get(this.uri) ?? "";
  }
  textSync() {
    if (fails("read", this.uri)) throw new Error("Read failed");
    return files.get(this.uri);
  }
  // Like the device, creating over an existing file empties it before any write.
  override create(options?: { overwrite?: boolean }) {
    if (this.exists && !options?.overwrite) throw new Error("File exists");
    if (fails("create", this.uri)) throw new Error("Create failed");
    if (fails("silent-create", this.uri)) return;
    files.set(this.uri, "");
  }
  override delete() {
    if (fails("delete", this.uri)) throw new Error("Delete failed");
    files.delete(this.uri);
  }
  writeSync(text: string) {
    if (fails("write", this.uri)) throw new Error("No space left on device");
    files.set(this.uri, text);
  }
  // Like the device, overwriting deletes the destination before the move itself, and a move
  // points the source object at the destination.
  moveSync(destination: File, options?: { overwrite?: boolean }) {
    if (destination.exists && !options?.overwrite) throw new Error("Destination exists");
    files.delete(destination.uri);
    if (fails("move", destination.uri)) throw new Error("Move failed");
    const text = files.get(this.uri)!;
    if (fails("partial", destination.uri)) {
      files.set(destination.uri, text.slice(0, text.length / 2));
      throw new Error("Copy failed");
    }
    files.set(destination.uri, text);
    if (fails("keep-source", this.uri)) throw new Error("Failed to delete source after move");
    files.delete(this.uri);
    this.uri = destination.uri;
  }
}
export const Paths = { cache: "cache", document: "document" };
