import { mkdir, readlink, rename } from "node:fs/promises";
import path from "node:path";
import { ClientError } from "@rakazo/core";
import type { LibraryHandle } from "koffi";
import koffi from "koffi";
import {
  mkdirChildViaDirectoryFdWin32,
  pathFromWindowsHandle,
  renameIntoDirectoryWin32,
} from "../providers/computer/desktop/desktop-sandbox-win32-path.js";

type KoffiFunction = ReturnType<LibraryHandle["func"]>;

let getPath: KoffiFunction | undefined;
let getNodeHandle: KoffiFunction | undefined;

/** Resolve the opened object, never the pathname that was used to open it. */
export async function fileHandlePath(fd: number): Promise<string> {
  if (process.platform === "linux") {
    // readlink preserves the kernel's path even if an ancestor has since been
    // replaced. realpath would follow the replacement and lose that guarantee.
    return readlink(`/proc/self/fd/${fd}`);
  }
  if (process.platform === "win32") {
    // Node descriptors belong to its own CRT. Looking them up in msvcrt.dll
    // can return an invalid or unrelated handle from a different descriptor table.
    getNodeHandle ??= koffi.load(null).func("intptr_t __cdecl uv_get_osfhandle(int fd)");
    return pathFromWindowsHandle(getNodeHandle(fd) as number | bigint);
  }
  if (process.platform === "darwin") {
    getPath ??= koffi.load("/usr/lib/libSystem.B.dylib").func("int fcntl(int fd, int cmd, ...)");
    const buffer = Buffer.alloc(1024); // Darwin MAXPATHLEN
    const result = getPath(fd, 50 /* F_GETPATH */, "void *", buffer) as number;
    const end = buffer.indexOf(0);
    if (result !== 0 || end <= 0) throw new Error("Cannot resolve the opened home file");
    return buffer.toString("utf8", 0, end);
  }
  throw new Error("Cannot securely read home files on this platform");
}

export class InvalidHomeFileError extends ClientError {
  constructor() {
    super("BAD_REQUEST", "Choose a regular file inside the workspace.");
  }
}

let mkdirAt: KoffiFunction | undefined;
let renameAt: KoffiFunction | undefined;

function assertChildName(name: string) {
  if (!name || name === "." || name === ".." || path.basename(name) !== name || name.includes("\0"))
    throw new InvalidHomeFileError();
}

export async function mkdirInDirectory(parentFd: number, name: string) {
  assertChildName(name);
  if (process.platform === "linux") return mkdir(`/proc/self/fd/${parentFd}/${name}`);
  if (process.platform === "win32") {
    mkdirChildViaDirectoryFdWin32(parentFd, name);
    return;
  }
  if (process.platform !== "darwin")
    throw new Error("Cannot securely create home directories on this platform");
  mkdirAt ??= koffi
    .load("/usr/lib/libSystem.B.dylib")
    .func("int mkdirat(int, const char *, uint16_t)");
  if (mkdirAt(parentFd, name, 0o777) !== 0) {
    if (koffi.errno() === koffi.os.errno.EEXIST) return;
    throw new Error("Cannot create home directory");
  }
}

/** Install into the held directory even when its original name has been replaced. */
export async function renameIntoDirectory(staged: string, parentFd: number, name: string) {
  assertChildName(name);
  if (process.platform === "linux") return rename(staged, `/proc/self/fd/${parentFd}/${name}`);
  if (process.platform === "win32") return renameIntoDirectoryWin32(staged, parentFd, name);
  if (process.platform !== "darwin")
    throw new Error("Cannot securely install home files on this platform");
  renameAt ??= koffi
    .load("/usr/lib/libSystem.B.dylib")
    .func("int renameat(int, const char *, int, const char *)");
  const move = renameAt;
  const source = path.resolve(staged);
  await new Promise<void>((resolve, reject) => {
    move.async(-1, source, parentFd, name, (error: Error | null, result: number) => {
      if (error || result !== 0) reject(error ?? new Error("Cannot replace home file"));
      else resolve();
    });
  });
}
