import { vi } from "vitest";

const files = vi.hoisted(() => new Map<string, string>());
/**
 * Copy steps throw while `copy` is true; file creation is silent while `create` is, as on iOS.
 * Copies pass over the `skip` directory without an error while it is set, as Android does
 * with a directory it cannot list.
 */
const failing = vi.hoisted(() => ({ remove: "", copy: false, create: false, skip: "" }));
vi.mock("expo-file-system", () => {
  class Directory {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get name() {
      return this.uri.split("/").pop()!;
    }
    get exists() {
      return [...files.keys()].some((path) => path.startsWith(`${this.uri}/`));
    }
    create() {}
    delete() {
      for (const path of [...files.keys()]) if (path.startsWith(`${this.uri}/`)) files.delete(path);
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
    // Like the device, a directory lands inside an existing destination.
    copySync(destination: Directory) {
      if (failing.copy) throw new Error("Copy failed");
      const target = destination.exists
        ? `${destination.uri}/${this.uri.split("/").pop()}`
        : destination.uri;
      const skip = failing.skip;
      for (const path of [...files.keys()])
        if (path.startsWith(`${this.uri}/`) && !(skip && path.startsWith(`${skip}/`)))
          files.set(target + path.slice(this.uri.length), files.get(path)!);
    }
  }
  class File extends Directory {
    override get exists() {
      return files.has(this.uri);
    }
    textSync() {
      return files.get(this.uri);
    }
    override create(options?: { overwrite?: boolean }) {
      if (this.exists && !options?.overwrite) throw new Error("File exists");
      if (failing.create) return;
      files.set(this.uri, "");
    }
    override delete() {
      if (this.uri === failing.remove) throw new Error("Delete failed");
      files.delete(this.uri);
    }
    writeSync(text: string) {
      files.set(this.uri, text);
    }
    moveSync(destination: File, options?: { overwrite?: boolean }) {
      if (destination.exists && !options?.overwrite) throw new Error("Destination exists");
      files.set(destination.uri, files.get(this.uri)!);
      files.delete(this.uri);
      this.uri = destination.uri;
    }
  }
  return { Directory, File, Paths: { cache: "cache", document: "document" } };
});

export { failing, files };
