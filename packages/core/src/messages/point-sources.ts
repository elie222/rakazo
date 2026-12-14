import type { PointSourceBlock, PointSourceInput } from "@rakazo/contracts";
import { POINT_SOURCE_MAX } from "@rakazo/contracts";
import { looksLikeCredential } from "../agent-import/credentials.js";
import { ClientError } from "../primitives/client-error.js";
import { sliceWellFormed } from "../primitives/utf8.js";
import { stripDirectionalControls } from "./text-safety.js";

export class PointSourceRefusedError extends ClientError {
  constructor() {
    super(
      "BAD_REQUEST",
      "A picked item looks like it holds a password or key, so nothing was sent. Remove it and try again.",
      "POINT_SOURCE_REFUSED",
    );
  }
}

function clean(value: string | undefined, max: number, oneLine = false): string | undefined {
  if (!value) return undefined;
  const printable = stripDirectionalControls(value.replace(/\p{Cs}/gu, "�")).replace(
    /\p{Cc}/gu,
    (c) => (c === "\n" || c === "\t" ? c : " "),
  );
  const shaped = oneLine
    ? printable.replace(/\s+/g, " ")
    : printable
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .replace(/\n{3,}/g, "\n\n");
  if (looksLikeCredential(shaped)) throw new PointSourceRefusedError();
  const trimmed = sliceWellFormed(shaped.trim(), max).trim();
  return trimmed || undefined;
}

function pageAddress(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    const address = `${url.origin}${url.pathname}`;
    return address.length <= POINT_SOURCE_MAX.pageUrl ? address : undefined;
  } catch {
    return undefined;
  }
}

export function pointSourceBlocks(sources: readonly PointSourceInput[]): PointSourceBlock[] {
  return sources.map((source) => {
    const block: PointSourceBlock = {
      kind: "point_source",
      app: clean(source.app, POINT_SOURCE_MAX.app, true) ?? "App",
      role: source.role,
      label: clean(source.label, POINT_SOURCE_MAX.label, true) ?? source.role,
    };
    const text = clean(source.text, POINT_SOURCE_MAX.text);
    const context = clean(source.context, POINT_SOURCE_MAX.context);
    const pageTitle = clean(source.pageTitle, POINT_SOURCE_MAX.pageTitle, true);
    const pageUrl = pageAddress(source.pageUrl);
    const windowTitle = clean(source.windowTitle, POINT_SOURCE_MAX.windowTitle, true);
    if (text) block.text = text;
    if (context) block.context = context;
    if (windowTitle) block.windowTitle = windowTitle;
    if (pageTitle) block.pageTitle = pageTitle;
    if (pageUrl) block.pageUrl = pageUrl;
    if (source.imageArtifactId) block.imageArtifactId = source.imageArtifactId;
    if ([source.pageUrl, pageUrl].some((part) => part && looksLikeCredential(part)))
      throw new PointSourceRefusedError();
    return block;
  });
}
export { pointSourceNote } from "./point-sources.prompt.js";
