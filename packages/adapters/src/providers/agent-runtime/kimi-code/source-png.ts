import { createHash } from "node:crypto";
import { MessageBlock } from "@rakazo/contracts";
import {
  assertInlinePngBounds,
  createInlinePngTurn,
  MAX_ACP_TEXT_BYTES,
  MAX_PNG_BYTES,
  MAX_PNG_PIXELS,
} from "./acp-text.js";

type WireInput = Parameters<typeof createInlinePngTurn>[0];
type Artifact = { id: string; size: number; hash: string; mimeType: string; storageKey: string };

// The first pilot accepts still images and does not load animation, compressed metadata,
// or bytes following the PNG end marker. Pixel data is still validated by the decoder.
const pngChunks = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "sRGB", "gAMA", "cHRM", "pHYs"]);

function hasSupportedPngEnvelope(bytes: Buffer): boolean {
  let cursor = 8;
  while (cursor + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(cursor);
    const next = cursor + 12 + size;
    const type = bytes.toString("latin1", cursor + 4, cursor + 8);
    if (!pngChunks.has(type) || next > bytes.length) return false;
    if (type === "IEND") return size === 0 && next === bytes.length;
    cursor = next;
  }
  return false;
}

/**
 * Prototype for the native owner-DM image path. The caller owns the authorized DB scope,
 * verified source/steering snapshot, and sandbox lifecycle. Never consume prepared images here.
 */
export async function prepareSourcePng(
  input: Omit<WireInput, "png" | "prompt"> & {
    sourceMessageId: string;
    source: { id: string; blocks: unknown } | undefined;
    hasSteeringAttachments: boolean;
    signal: AbortSignal;
  },
  storage: {
    findOwnedArtifact(id: string): Promise<Artifact | null>;
    /** Implementations must stop reading at this ceiling, not just slice the result. */
    read(
      storageKey: string,
      options: { maxBytes: number; signal: AbortSignal },
    ): Promise<Uint8Array>;
  },
) {
  const refused = () => ({ ok: false, reason: "unsupported-source-image" }) as const;
  const { source, sourceMessageId, hasSteeringAttachments, signal } = input;
  signal.throwIfAborted();
  if (!sourceMessageId || !source || source.id !== sourceMessageId || hasSteeringAttachments) {
    return refused();
  }
  const blocks = MessageBlock.array().safeParse(source.blocks);
  if (!blocks.success) return refused();
  // Caller-provided task/history text has not been admitted for this first image path.
  // Preserve the current source text, and send no placeholder for an image-only source.
  const prompt = blocks.data
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n");
  if (Buffer.byteLength(prompt) > MAX_ACP_TEXT_BYTES) return refused();
  const attachments = blocks.data.filter((block) => block.kind !== "text");
  const image = attachments[0];
  if (
    attachments.length !== 1 ||
    image?.kind !== "image" ||
    image.imageHandling !== "confirm" ||
    image.mimeType !== "image/png" ||
    input.modelImageCapability !== "supported"
  ) {
    return refused();
  }
  const artifact = await storage.findOwnedArtifact(image.artifactId);
  signal.throwIfAborted();
  if (
    !artifact ||
    artifact.id !== image.artifactId ||
    artifact.mimeType !== image.mimeType ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size <= 0 ||
    artifact.size > MAX_PNG_BYTES
  ) {
    return refused();
  }
  try {
    const bytes = await storage.read(artifact.storageKey, { maxBytes: artifact.size, signal });
    signal.throwIfAborted();
    // Refuse oversized returns before making another copy even if the reader misbehaves.
    if (bytes.byteLength !== artifact.size) return refused();
    const original = Buffer.from(bytes);
    signal.throwIfAborted();
    if (createHash("sha256").update(original).digest("hex") !== artifact.hash) return refused();
    assertInlinePngBounds(original);
    if (!hasSupportedPngEnvelope(original)) return refused();
    const { default: sharp } = await import("sharp");
    signal.throwIfAborted();
    const raster = sharp(original, { limitInputPixels: MAX_PNG_PIXELS, failOn: "warning" });
    const meta = await raster.metadata();
    signal.throwIfAborted();
    if (meta.format !== "png" || (meta.pages ?? 1) !== 1) return refused();
    await raster.raw({ depth: "uchar" }).toBuffer();
    signal.throwIfAborted();
    const turn = createInlinePngTurn({
      cwd: input.cwd,
      prompt,
      modelImageCapability: input.modelImageCapability,
      png: original,
    });
    return { ok: true, turn } as const;
  } catch (_error) {
    signal.throwIfAborted();
    return refused();
  }
}
