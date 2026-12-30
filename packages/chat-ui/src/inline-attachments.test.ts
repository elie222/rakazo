import { describe, expect, it } from "vitest";
import type { InlineImageAttachment } from "./inline-attachments.js";
import { listEmbeddedAttachmentIds, parseInlineAttachmentSegments } from "./inline-attachments.js";

const attachments: InlineImageAttachment[] = [
  { artifactId: "art-1", name: "before.png", mimeType: "image/png" },
  { artifactId: "art-2", name: "report.pdf", mimeType: "application/pdf" },
];

describe("parseInlineAttachmentSegments", () => {
  it("resolves inline attachment images by filename or artifactId", () => {
    const markdown =
      "Before:\n![Old UI](attachment:Before.png)\nAlso ![Same](attachment:art-1)\nDone.";
    expect(parseInlineAttachmentSegments(markdown, attachments)).toEqual([
      { kind: "text", text: "Before:\n" },
      {
        kind: "image",
        alt: "Old UI",
        artifactId: "art-1",
        name: "before.png",
        mimeType: "image/png",
      },
      { kind: "text", text: "\nAlso " },
      {
        kind: "image",
        alt: "Same",
        artifactId: "art-1",
        name: "before.png",
        mimeType: "image/png",
      },
      { kind: "text", text: "\nDone." },
    ]);
    expect([...listEmbeddedAttachmentIds(markdown, attachments)]).toEqual(["art-1"]);
  });

  it("leaves unknown, non-image, and external references untouched as text", () => {
    const markdown =
      "Skip ![PDF](attachment:report.pdf) and ![Missing](attachment:nope.png) and ![Ext](https://example.com/a.png)";
    expect(parseInlineAttachmentSegments(markdown, attachments)).toEqual([
      { kind: "text", text: markdown },
    ]);
    expect(listEmbeddedAttachmentIds(markdown, attachments).size).toBe(0);
  });
});
