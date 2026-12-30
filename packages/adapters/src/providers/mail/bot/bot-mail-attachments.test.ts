import { describe, expect, it } from "vitest";
import { sanitizeAttachmentFilename, validateBotEmailAttachments } from "./bot-mail-attachments.js";

describe("sanitizeAttachmentFilename", () => {
  it("strips path traversal, quotes, and control characters", () => {
    expect(sanitizeAttachmentFilename('../reports/Q4 "final"\r\n.pdf')).toBe("Q4 final.pdf");
    expect(sanitizeAttachmentFilename("C:\\tmp\\summary.csv")).toBe("summary.csv");
    expect(sanitizeAttachmentFilename("   ")).toBe("attachment");
  });
});

describe("validateBotEmailAttachments", () => {
  it("accepts valid attachments and returns sanitized filenames with total bytes", () => {
    const result = validateBotEmailAttachments([
      { filename: "/tmp/report.pdf", mimeType: "application/pdf", sizeBytes: 1024 },
      { filename: "data.csv", mimeType: "text/csv", sizeBytes: 512, artifactId: "art-1" },
    ]);
    expect(result).toEqual({
      ok: true,
      totalBytes: 1536,
      attachments: [
        { filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 1024 },
        { filename: "data.csv", mimeType: "text/csv", sizeBytes: 512, artifactId: "art-1" },
      ],
    });
  });

  it("enforces max count, per-file limit, total limit, and MIME type format", () => {
    expect(
      validateBotEmailAttachments(
        [
          { filename: "a.txt", mimeType: "text/plain", sizeBytes: 10 },
          { filename: "b.txt", mimeType: "text/plain", sizeBytes: 10 },
        ],
        { maxCount: 1 },
      ).ok,
    ).toBe(false);
    expect(
      validateBotEmailAttachments(
        [{ filename: "big.bin", mimeType: "application/octet-stream", sizeBytes: 200 }],
        { maxFileBytes: 100 },
      ).ok,
    ).toBe(false);
    expect(
      validateBotEmailAttachments(
        [
          { filename: "a.bin", mimeType: "application/octet-stream", sizeBytes: 60 },
          { filename: "b.bin", mimeType: "application/octet-stream", sizeBytes: 60 },
        ],
        { maxTotalBytes: 100 },
      ).ok,
    ).toBe(false);
    expect(
      validateBotEmailAttachments([{ filename: "bad.txt", mimeType: "invalid", sizeBytes: 5 }]).ok,
    ).toBe(false);
  });
});
