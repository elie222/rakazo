import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_ALLOWED_MIME_TYPES,
  ATTACHMENT_ARCHIVE_MIME_TYPES,
  ATTACHMENT_AUDIO_MIME_TYPES,
  ATTACHMENT_IMAGE_MIME_TYPES,
  appContract,
  artifactPreviewKind,
  attachmentMaxCount,
  isAllowedAttachmentMimeType,
  isAttachmentArchiveMimeType,
  isAttachmentAudioMimeType,
  isCsvMimeType,
  isOfficePreviewKind,
  MessageBlock,
} from "../index.js";

describe("attachment contracts", () => {
  it("falls back to four attachments for older servers", () => {
    expect(attachmentMaxCount()).toBe(4);
    expect(attachmentMaxCount(null)).toBe(4);
    expect(attachmentMaxCount({})).toBe(4);
    expect(attachmentMaxCount({ maxAttachmentsPerMessage: 8 })).toBe(8);
  });
  it("allows configured counts through the RPC schema up to the hard ceiling", () => {
    const schema = appContract.threads.send["~orpc"].inputSchema!;
    for (const count of [4, 5, 100]) {
      expect(
        schema.safeParse({
          botId: "bot-1",
          artifactIds: Array.from({ length: count }, (_, i) => `artifact-${i}`),
        }).success,
      ).toBe(true);
    }
    expect(
      schema.safeParse({
        botId: "bot-1",
        artifactIds: Array.from({ length: 101 }, (_, i) => `artifact-${i}`),
      }).success,
    ).toBe(false);
  });

  it.each(["video/quicktime", "video/3gpp", "image/heic", "image/heif"])(
    "allows %s as a file, never as a vision image or inline preview",
    (mimeType) => {
      expect(ATTACHMENT_ALLOWED_MIME_TYPES).toContain(mimeType);
      expect(isAllowedAttachmentMimeType(mimeType)).toBe(true);
      expect(ATTACHMENT_IMAGE_MIME_TYPES).not.toContain(mimeType);
      expect(artifactPreviewKind(mimeType)).toBe("none");
    },
  );

  it.each(ATTACHMENT_AUDIO_MIME_TYPES)("allows %s as an audio file block", (mimeType) => {
    expect(isAllowedAttachmentMimeType(mimeType)).toBe(true);
    expect(isAttachmentAudioMimeType(mimeType)).toBe(true);
    expect(
      MessageBlock.parse({ kind: "file", artifactId: "audio-1", mimeType, name: "clip", size: 42 }),
    ).toMatchObject({ kind: "file", mimeType });
  });
  it("rejects unknown audio", () => {
    expect(isAllowedAttachmentMimeType("audio/flac")).toBe(false);
    expect(isAttachmentAudioMimeType("audio/flac")).toBe(false);
    expect(isAttachmentAudioMimeType("video/mp4")).toBe(false);
  });
  it.each(ATTACHMENT_ARCHIVE_MIME_TYPES)("allows %s as an archive file block", (mimeType) => {
    expect(isAllowedAttachmentMimeType(mimeType)).toBe(true);
    expect(isAttachmentArchiveMimeType(mimeType)).toBe(true);
    expect(artifactPreviewKind(mimeType)).toBe("none");
    expect(
      MessageBlock.parse({
        kind: "file",
        artifactId: "archive-1",
        mimeType,
        name: "bundle",
        size: 42,
      }),
    ).toMatchObject({ kind: "file", mimeType });
  });
  it("rejects unknown archive types", () => {
    expect(isAllowedAttachmentMimeType("application/x-tar")).toBe(false);
    expect(isAttachmentArchiveMimeType("application/x-tar")).toBe(false);
    expect(isAttachmentArchiveMimeType("application/pdf")).toBe(false);
  });
  it.each([
    ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "document"],
    ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "presentation"],
    ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "spreadsheet"],
    [
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; charset=binary",
      "spreadsheet",
    ],
  ] as const)("previews %s as an office %s", (mimeType, kind) => {
    expect(artifactPreviewKind(mimeType)).toBe(kind);
    expect(isOfficePreviewKind(artifactPreviewKind(mimeType))).toBe(true);
  });
  it("recognizes a CSV whatever its case or parameters", () => {
    expect(isCsvMimeType(" Text/CSV ; charset=utf-8")).toBe(true);
    expect(isCsvMimeType("text/plain")).toBe(false);
  });
  it("previews text files as text on every client", () => {
    expect(artifactPreviewKind("text/plain")).toBe("text");
    expect(artifactPreviewKind("text/csv; charset=utf-8")).toBe("text");
    expect(artifactPreviewKind("application/json")).toBe("text");
    expect(artifactPreviewKind("text/markdown")).toBe("markdown");
    expect(artifactPreviewKind("text/html")).toBe("html");
    expect(artifactPreviewKind("video/mp4")).toBe("video");
    expect(artifactPreviewKind("application/pdf")).toBe("pdf");
    expect(artifactPreviewKind("image/png")).toBe("image");
  });
});
