import { open } from "node:fs/promises";
import { bestEffort } from "@rakazo/logging";

const MDMP_SIGNATURE = 0x504d444d; // "MDMP"
const HEADER_SIZE = 32;
const DIRECTORY_ENTRY_SIZE = 12;
const STREAM_MODULE_LIST = 4;
const STREAM_EXCEPTION = 6;
const EXCEPTION_STREAM_MIN_SIZE = 32;
const MODULE_ENTRY_SIZE = 108;
const MAX_STREAMS = 64;
const MAX_MODULES = 2048;
const MAX_MODULE_NAME_BYTES = 2048;
const SAFE_MODULE_NAME = /^[a-zA-Z0-9._-]{1,64}$/;

interface MinidumpMetadata {
  code: string;
  location?: string;
}

async function readSlice(
  handle: Awaited<ReturnType<typeof open>>,
  offset: number,
  length: number,
): Promise<Buffer | null> {
  if (offset < 0 || length <= 0) return null;
  const buf = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buf, 0, length, offset);
  return bytesRead === length ? buf : null;
}

function sanitizeModuleBasename(rawPath: string): string | null {
  const cleaned = rawPath.replace(/\0+$/, "");
  const parts = cleaned.split(/[\\/]/);
  const base = parts[parts.length - 1]?.trim();
  return base && SAFE_MODULE_NAME.test(base) ? base : null;
}

/**
 * Extract only the exception code and faulting module+offset from a Crashpad minidump.
 * Reads only the fixed MDMP header, stream directory, exception record and module list —
 * never stack, heap, or other raw process memory streams.
 */
export async function readMinidumpMetadata(filePath: string): Promise<MinidumpMetadata | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    const header = await readSlice(handle, 0, HEADER_SIZE);
    if (!header || header.readUInt32LE(0) !== MDMP_SIGNATURE) return null;

    const streamCount = header.readUInt32LE(8);
    const directoryRva = header.readUInt32LE(12);
    if (streamCount === 0 || streamCount > MAX_STREAMS) return null;

    const directory = await readSlice(handle, directoryRva, streamCount * DIRECTORY_ENTRY_SIZE);
    if (!directory) return null;

    let exceptionStream: { rva: number; size: number } | undefined;
    let moduleListStream: { rva: number; size: number } | undefined;
    for (let i = 0; i < streamCount; i++) {
      const base = i * DIRECTORY_ENTRY_SIZE;
      const type = directory.readUInt32LE(base);
      const size = directory.readUInt32LE(base + 4);
      const rva = directory.readUInt32LE(base + 8);
      if (type === STREAM_EXCEPTION) exceptionStream = { rva, size };
      else if (type === STREAM_MODULE_LIST) moduleListStream = { rva, size };
    }
    if (!exceptionStream || exceptionStream.size < EXCEPTION_STREAM_MIN_SIZE) return null;

    const exceptionBuf = await readSlice(handle, exceptionStream.rva, EXCEPTION_STREAM_MIN_SIZE);
    if (!exceptionBuf) return null;

    const exceptionCode = exceptionBuf.readUInt32LE(8);
    const exceptionAddress = exceptionBuf.readBigUInt64LE(24);
    const code = `0x${exceptionCode.toString(16)}`;

    let location: string | undefined;
    if (moduleListStream && moduleListStream.size >= 4) {
      const countBuf = await readSlice(handle, moduleListStream.rva, 4);
      const moduleCount = countBuf ? Math.min(countBuf.readUInt32LE(0), MAX_MODULES) : 0;
      const listBytes = moduleCount * MODULE_ENTRY_SIZE;
      if (moduleCount > 0 && moduleListStream.size >= 4 + listBytes) {
        const modulesBuf = await readSlice(handle, moduleListStream.rva + 4, listBytes);
        if (modulesBuf) {
          for (let i = 0; i < moduleCount; i++) {
            const offset = i * MODULE_ENTRY_SIZE;
            const imageBase = modulesBuf.readBigUInt64LE(offset);
            const imageSize = BigInt(modulesBuf.readUInt32LE(offset + 8));
            if (exceptionAddress >= imageBase && exceptionAddress < imageBase + imageSize) {
              const nameRva = modulesBuf.readUInt32LE(offset + 20);
              const nameLenBuf = await readSlice(handle, nameRva, 4);
              const nameBytes = nameLenBuf?.readUInt32LE(0) ?? 0;
              if (nameBytes > 0 && nameBytes <= MAX_MODULE_NAME_BYTES) {
                const nameBuf = await readSlice(handle, nameRva + 4, nameBytes);
                const basename = nameBuf
                  ? sanitizeModuleBasename(nameBuf.toString("utf16le"))
                  : null;
                if (basename) {
                  const rva = exceptionAddress - imageBase;
                  location = `${basename}+0x${rva.toString(16)}`;
                }
              }
              break;
            }
          }
        }
      }
    }

    return location ? { code, location } : { code };
  } catch {
    return null;
  } finally {
    if (handle) await bestEffort("close minidump", handle.close());
  }
}
