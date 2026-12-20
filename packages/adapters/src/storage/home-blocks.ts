import { promisify } from "node:util";
import { constants, zstdCompress, zstdDecompress } from "node:zlib";
import { ByteReader, HomeArchiveError } from "./home-archive.js";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);
const magic = Buffer.from("RKZB\x01");
const windowLog = 21;
const maxBlock = 2 ** windowLog;

// Inside the authenticated object, each block has two big-endian u32 lengths.
// Equal lengths mean raw bytes. The inner RKZH stream still owns the end marker.
export async function* compressHome(source: AsyncIterable<Buffer>) {
  yield magic;
  for await (const chunk of source) {
    for (let offset = 0; offset < chunk.length; offset += maxBlock) {
      const raw = chunk.subarray(offset, offset + maxBlock);
      const compressed = await compress(raw, {
        params: { [constants.ZSTD_c_compressionLevel]: 1 },
      });
      const body = compressed.length < raw.length ? compressed : raw;
      const header = Buffer.alloc(8);
      header.writeUInt32BE(raw.length);
      header.writeUInt32BE(body.length, 4);
      yield header;
      yield body;
    }
  }
}

export async function* decodeHome(source: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
  const reader = new ByteReader(source, signal);
  try {
    const prefix = await reader.read(magic.length);
    if (!prefix.equals(magic)) {
      yield prefix;
      yield* reader.rest();
      return;
    }
    while (!(await reader.atEnd())) {
      const header = await reader.read(8);
      const size = header.readUInt32BE();
      const stored = header.readUInt32BE(4);
      if (!stored || stored > size || size > maxBlock)
        throw new HomeArchiveError("Invalid home block lengths");
      const body = await reader.read(stored);
      const block =
        stored === size
          ? body
          : await decompress(body, {
              maxOutputLength: size,
              params: { [constants.ZSTD_d_windowLogMax]: windowLog },
            });
      if (block.length !== size) throw new HomeArchiveError("Incorrect home block size");
      yield block;
    }
  } finally {
    await reader.close();
  }
}
