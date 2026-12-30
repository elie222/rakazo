import { artifactPreviewKind } from "@rakazo/contracts";
import { truncatePlainText } from "@rakazo/core";
import type { File } from "expo-file-system";
import { FileMode } from "expo-file-system";

export type PreviewContent =
  | { kind: "html"; html: string }
  | { kind: "markdown"; text: string }
  | { kind: "text"; text: string }
  | { kind: "table"; mimeType: string; text: string; cut: boolean }
  | { kind: "pdf"; uri: string }
  | { kind: "image"; uri: string }
  | { kind: "video"; uri: string }
  | { kind: "too-large" }
  | { kind: "unsupported" };

/** Past this many characters text gets slow to lay out; share the file to read the rest. */
const TEXT_PREVIEW_LIMIT = 100_000;
/** More than the limit can take: a character is at most three bytes of UTF-8. */
const TEXT_PREVIEW_MAX_BYTES = 4 * TEXT_PREVIEW_LIMIT;

async function readTextStart(file: File): Promise<{ text: string; cut: boolean }> {
  const text = file.size > TEXT_PREVIEW_MAX_BYTES ? await readStart(file) : await file.text();
  return text.length > TEXT_PREVIEW_LIMIT
    ? { text: truncatePlainText(text, TEXT_PREVIEW_LIMIT), cut: true }
    : { text, cut: false };
}

async function readTextPreview(file: File): Promise<string> {
  const { text, cut } = await readTextStart(file);
  return cut ? `${text}\n…` : text;
}

async function readStart(file: File): Promise<string> {
  const handle = file.open(FileMode.ReadOnly);
  try {
    return new TextDecoder().decode(await handle.readBytes(TEXT_PREVIEW_MAX_BYTES));
  } finally {
    handle.close();
  }
}

function baseMimeType(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** Whole HTML pages larger than this are too heavy to load into a mobile WebView. */
const HTML_PREVIEW_MAX_BYTES = 10 * 1024 * 1024;

export async function computePreview(mimeType: string, file: File): Promise<PreviewContent> {
  switch (artifactPreviewKind(mimeType)) {
    case "html":
      // A page cut short would be broken, so it is shown whole or not at all.
      return file.size > HTML_PREVIEW_MAX_BYTES
        ? { kind: "too-large" }
        : { kind: "html", html: await file.text() };
    case "markdown":
      return { kind: "markdown", text: await readTextPreview(file) };
    case "text": {
      const normalized = baseMimeType(mimeType);
      if (normalized === "text/csv" || normalized === "text/tab-separated-values")
        return { kind: "table", mimeType: normalized, ...(await readTextStart(file)) };
      return { kind: "text", text: await readTextPreview(file) };
    }
    case "pdf":
      return { kind: "pdf", uri: file.uri };
    case "image":
      return { kind: "image", uri: file.uri };
    case "video":
      return { kind: "video", uri: file.uri };
    case "none":
      return { kind: "unsupported" };
  }
}
