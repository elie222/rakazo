import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { fileHandlePath, mkdirInDirectory, renameIntoDirectory } from "./file-handle-path.js";

it("resolves the held file after its original pathname is replaced", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-fd-path-"));
  try {
    const parent = path.join(root, "parent");
    const outside = path.join(root, "outside");
    await mkdir(parent);
    await mkdir(outside);
    await writeFile(path.join(parent, "file"), "original");
    await writeFile(path.join(outside, "file"), "replacement");
    const handle = await open(path.join(parent, "file"), "r");
    try {
      const canonical = await realpath(root);
      expect(await fileHandlePath(handle.fd)).toBe(path.join(canonical, "parent/file"));
      // Windows prevents moving a directory with an open child, but permits
      // moving the file itself. POSIX also exercises parent replacement here.
      const moved = process.platform === "win32" ? "parent/moved" : "moved/file";
      if (process.platform === "win32") {
        await rename(path.join(parent, "file"), path.join(root, moved));
        await symlink(path.join(outside, "file"), path.join(parent, "file"));
      } else {
        await rename(parent, path.join(root, "moved"));
        await symlink(outside, parent, "junction");
      }
      const expected = path.join(canonical, moved);
      expect(await fileHandlePath(handle.fd)).toBe(expected);
      expect(await handle.readFile("utf8")).toBe("original");
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("installs a staged file in the held directory after a parent rename", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "rakazo-install-"));
  try {
    const parent = path.join(root, "parent");
    const moved = path.join(root, "moved");
    const staged = path.join(root, "staged");
    await mkdir(parent);
    await writeFile(path.join(parent, "file"), "original");
    await writeFile(staged, "replacement");
    const handle = await open(parent, "r");
    try {
      await rename(parent, moved);
      await mkdir(parent);
      await mkdirInDirectory(handle.fd, "nested");
      expect(await realpath(path.join(moved, "nested"))).toBe(
        path.join(await realpath(moved), "nested"),
      );
      await renameIntoDirectory(staged, handle.fd, "file");
      expect(await readFile(path.join(moved, "file"), "utf8")).toBe("replacement");
      await expect(readFile(path.join(parent, "file"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
