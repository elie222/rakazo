import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readMinidumpMetadata } from "./minidump-metadata.js";

function buildMinidump(options: {
  exceptionCode: number;
  exceptionAddress: bigint;
  modules?: Array<{ base: bigint; size: number; path: string }>;
}): Buffer {
  const modules = options.modules ?? [];
  const headerSize = 32;
  const streamCount = modules.length > 0 ? 2 : 1;
  const dirRva = headerSize;
  const dirSize = streamCount * 12;

  const exceptionRva = dirRva + dirSize;
  const exceptionSize = 168;

  const moduleListRva = exceptionRva + exceptionSize;
  const moduleListSize = 4 + modules.length * 108;

  let cursor = modules.length > 0 ? moduleListRva + moduleListSize : moduleListRva;
  const stringEntries: Array<{ rva: number; buf: Buffer }> = [];
  for (const mod of modules) {
    const utf16 = Buffer.from(mod.path, "utf16le");
    const entry = Buffer.alloc(4 + utf16.length + 2);
    entry.writeUInt32LE(utf16.length, 0);
    utf16.copy(entry, 4);
    stringEntries.push({ rva: cursor, buf: entry });
    cursor += entry.length;
  }

  const out = Buffer.alloc(cursor);
  // MINIDUMP_HEADER
  out.writeUInt32LE(0x504d444d, 0);
  out.writeUInt32LE(streamCount, 8);
  out.writeUInt32LE(dirRva, 12);

  // Directory entry 0: ExceptionStream (6)
  out.writeUInt32LE(6, dirRva);
  out.writeUInt32LE(exceptionSize, dirRva + 4);
  out.writeUInt32LE(exceptionRva, dirRva + 8);

  if (modules.length > 0) {
    // Directory entry 1: ModuleListStream (4)
    out.writeUInt32LE(4, dirRva + 12);
    out.writeUInt32LE(moduleListSize, dirRva + 16);
    out.writeUInt32LE(moduleListRva, dirRva + 20);
  }

  // ExceptionStream
  out.writeUInt32LE(options.exceptionCode >>> 0, exceptionRva + 8);
  out.writeBigUInt64LE(options.exceptionAddress, exceptionRva + 24);

  // ModuleListStream
  if (modules.length > 0) {
    out.writeUInt32LE(modules.length, moduleListRva);
    modules.forEach((mod, index) => {
      const off = moduleListRva + 4 + index * 108;
      out.writeBigUInt64LE(mod.base, off);
      out.writeUInt32LE(mod.size, off + 8);
      out.writeUInt32LE(stringEntries[index]!.rva, off + 20);
    });
    for (const str of stringEntries) {
      str.buf.copy(out, str.rva);
    }
  }

  return out;
}

describe("minidump metadata extraction", () => {
  it("extracts exception code and sanitized module basename + relative offset", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-dmp-"));
    try {
      const dump = path.join(dir, "crash.dmp");
      await writeFile(
        dump,
        buildMinidump({
          exceptionCode: 0xc0000005,
          exceptionAddress: 0x00007ff6a0000000n + 0x7f6e477n,
          modules: [
            {
              base: 0x00007ff690000000n,
              size: 0x100000,
              path: "C:\\Windows\\System32\\ntdll.dll",
            },
            {
              base: 0x00007ff6a0000000n,
              size: 0x10000000,
              path: "C:\\Users\\Alice\\AppData\\Local\\Programs\\Rakazo\\Rakazo.exe",
            },
          ],
        }),
      );
      await expect(readMinidumpMetadata(dump)).resolves.toEqual({
        code: "0xc0000005",
        location: "Rakazo.exe+0x7f6e477",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns only the exception code when no module matches or the basename is unsafe", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-dmp-"));
    try {
      const dump = path.join(dir, "nomod.dmp");
      await writeFile(
        dump,
        buildMinidump({
          exceptionCode: 0xc0000005,
          exceptionAddress: 0x1234n,
          modules: [
            {
              base: 0x1000n,
              size: 0x1000,
              path: "/Users/alice/private space name.dylib",
            },
          ],
        }),
      );
      await expect(readMinidumpMetadata(dump)).resolves.toEqual({ code: "0xc0000005" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("returns null for non-minidump or missing files", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "rakazo-dmp-"));
    try {
      const bad = path.join(dir, "not-a-dump.dmp");
      await writeFile(bad, "not a minidump");
      await expect(readMinidumpMetadata(bad)).resolves.toBeNull();
      await expect(readMinidumpMetadata(path.join(dir, "missing.dmp"))).resolves.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
