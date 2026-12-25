/// <reference path="./sucrase-parser.d.ts" />
import type { PageCollectionBinding, PageLiveBinding, PageWidgetLayout } from "@rakazo/contracts";
import {
  PAGE_COLLECTIONS_MAX,
  PAGE_LIVE_ARGS_MAX_BYTES,
  PAGE_LIVE_SOURCES_MAX,
  PAGE_SOURCE_ID_MAX_LENGTH,
  PageCollectionBindingSchema,
  PageLiveBindingSchema,
  WidgetLayoutSchema,
} from "@rakazo/contracts";
import { PAGE_LIBRARIES, pageLibrariesHeader } from "@rakazo/core/page-viewer";
import { transform } from "sucrase";
import { parse } from "sucrase/dist/parser/index.js";
import { TokenType } from "sucrase/dist/parser/tokenizer/types.js";

export { widgetValues } from "./widget.js";

type DeclaredWidget = PageWidgetLayout & {
  id: string;
  snapshot: unknown;
  live: PageLiveBinding | null;
};

export function pageWidget(source: string): DeclaredWidget | undefined {
  let found: DeclaredWidget | undefined;
  for (const [id, entry] of Object.entries(declaredObject(source) ?? {})) {
    if (!entry || typeof entry !== "object" || !("widget" in entry)) continue;
    if (found) throw new Error("Only one source can define a Home Screen widget.");
    const layout = WidgetLayoutSchema.safeParse(entry.widget);
    if (!layout.success)
      throw new Error(
        "A widget needs layout metrics or list and 1–6 fields with a label and a path array.",
      );
    const record = entry as Record<string, unknown>;
    found = {
      id,
      ...layout.data,
      snapshot: record.value ?? record.snapshot,
      live: liveOf(id, entry),
    };
  }
  return found;
}

/**
 * Page JSX to a CommonJS body. The save check compiles once and keeps the viewer code. The
 * page-sources comment is blanked, line breaks kept, so the viewer never carries a live source's
 * tool or arguments.
 */
export function compilePageSource(source: string): string {
  return transform(
    source.replace(SOURCES_PRAGMA, (comment) => comment.replace(/[^\n]/g, "")),
    {
      transforms: ["jsx", "imports"],
      jsxRuntime: "classic",
      production: true,
      filePath: "page.jsx",
    },
  ).code;
}

const SOURCES_PRAGMA =
  /^\uFEFF?\s*\/\*(?!\*)[ \t]*page-sources(?:[ \t]*\r?\n|[ \t]+(?=\{))([\s\S]*?)\*\//;

const encoder = new TextEncoder();

function declaredObject(source: string): Record<string, unknown> | null {
  const match = SOURCES_PRAGMA.exec(source);
  if (!match) return null;
  let declared: unknown;
  try {
    declared = JSON.parse(match[1]!);
  } catch {
    throw new Error("The page-sources comment at the top of the page is not valid JSON.");
  }
  return declared && typeof declared === "object" && !Array.isArray(declared)
    ? (declared as Record<string, unknown>)
    : null;
}

/** The page with new snapshots for sources it already declares; everything else stays as it is. */
export function replaceSourceData(
  source: string,
  data: Record<string, unknown>,
  asOf: string,
): string {
  const declared = declaredObject(source) ?? {};
  const next = { ...declared };
  for (const [id, snapshot] of Object.entries(data)) {
    if (!Object.hasOwn(declared, id))
      throw new Error(`The page declares no source "${id}" in its page-sources comment.`);
    const entry = declared[id];
    // Readers prefer value over snapshot, so an old one would hide the new data.
    const { value: _value, ...rest } = (entry && typeof entry === "object" ? entry : {}) as Record<
      string,
      unknown
    >;
    next[id] = { ...rest, snapshot, asOf };
  }
  return source.replace(SOURCES_PRAGMA, (comment, old: string) => {
    // One line stays one line and an indented block stays indented, so an approval card shows
    // only what changed.
    const json = JSON.stringify(next, null, old.trim().includes("\n") ? 2 : 0);
    // "*/" inside a value would end the comment early.
    return comment.replace(`${old}*/`, () => `${json.replaceAll("*/", "*\\/")}\n*/`);
  });
}

function checkSourceId(id: string) {
  if (id.length > PAGE_SOURCE_ID_MAX_LENGTH) {
    throw new Error(`Source id "${id.slice(0, 20)}…" is longer than ${PAGE_SOURCE_ID_MAX_LENGTH}.`);
  }
}

function collectionOf(id: string, entry: unknown): PageCollectionBinding | null {
  if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "collection")) return null;
  checkSourceId(id);
  const parsed = PageCollectionBindingSchema.safeParse(entry);
  if (!parsed.success) {
    throw new Error(
      `Source "${id}": a list source is {"collection": "<collection id>", "fields"?: [field ids], "allow"?: ["create", "update", "delete"]} and nothing else.`,
    );
  }
  return parsed.data;
}

/** The lists a page connects to, by source id, checked for shape. Read back as live bindings are. */
export function pageCollectionBindings(source: string): Record<string, PageCollectionBinding> {
  const bindings: Record<string, PageCollectionBinding> = Object.create(null);
  for (const [id, entry] of Object.entries(declaredObject(source) ?? {})) {
    const binding = collectionOf(id, entry);
    if (binding) bindings[id] = binding;
  }
  if (Object.keys(bindings).length > PAGE_COLLECTIONS_MAX) {
    throw new Error(`A page connects to at most ${PAGE_COLLECTIONS_MAX} lists.`);
  }
  return bindings;
}

function liveOf(id: string, entry: unknown): PageLiveBinding | null {
  if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "live")) return null;
  checkSourceId(id);
  const parsed = PageLiveBindingSchema.safeParse((entry as { live: unknown }).live);
  if (!parsed.success) {
    throw new Error(
      `Source "${id}": live must be {"tool": string, "args"?: object, "refreshSeconds"?: whole number of seconds}.`,
    );
  }
  if (
    parsed.data.args !== undefined &&
    encoder.encode(JSON.stringify(parsed.data.args)).length > PAGE_LIVE_ARGS_MAX_BYTES
  ) {
    throw new Error(`Source "${id}": live args are over ${PAGE_LIVE_ARGS_MAX_BYTES} bytes.`);
  }
  return parsed.data;
}

/**
 * The live bindings a page declares, by source id, checked for shape and size. They are read back
 * from the stored source whenever a viewer asks for a live value, never from the viewer.
 */
export function pageLiveBindings(source: string): Record<string, PageLiveBinding> {
  const declared = declaredObject(source);
  const bindings: Record<string, PageLiveBinding> = Object.create(null);
  for (const [id, entry] of Object.entries(declared ?? {})) {
    const live = liveOf(id, entry);
    if (live) bindings[id] = live;
  }
  if (Object.keys(bindings).length > PAGE_LIVE_SOURCES_MAX) {
    throw new Error(`A page declares at most ${PAGE_LIVE_SOURCES_MAX} live sources.`);
  }
  return bindings;
}

/**
 * A page may open with a comment declaring data sources: `/* page-sources` then a JSON object
 * of snapshots keyed by id. useSource reads them back. A source with `live` is also refreshed by
 * the host; the viewer code keeps only whether it is live and how often, never the tool or args.
 * Of a list source it keeps only that it is one.
 */
export function declaredSources(source: string): string {
  const declared = declaredObject(source);
  if (!declared) return "";
  pageWidget(source);
  const bindings = pageLiveBindings(source);
  const collections = pageCollectionBindings(source);
  const visible = Object.fromEntries(
    Object.entries(declared).map(([id, entry]) => {
      if (collections[id]) return [id, { collection: true }];
      const live = bindings[id];
      if (!live || !entry || typeof entry !== "object") return [id, entry];
      const { live: _live, ...rest } = entry as Record<string, unknown>;
      return [id, { ...rest, live: { refreshSeconds: live.refreshSeconds } }];
    }),
  );
  return `globalThis.__rakazoPageSources=${JSON.stringify(visible)};`;
}

/** The libraries a page's import statements name, read from the compiler's own tokens. */
function importedLibraries(source: string) {
  const { tokens } = parse(source, true, false, false);
  const modules = new Set<string>();
  let importing = false;
  for (const token of tokens) {
    if (token.type === TokenType._import) importing = true;
    else if (importing && token.type === TokenType.string) {
      modules.add(source.slice(token.start + 1, token.end - 1));
      importing = false;
    }
  }
  return PAGE_LIBRARIES.filter((name) => modules.has(name));
}

/**
 * The page as the viewer runs it, compiled here so the viewer ships without the compiler. Its
 * libraries and sources are declared on the first line, so error line numbers still match the
 * source, and a page that cannot compile becomes code that throws, which the viewer shows as the
 * page's error.
 */
export function pageViewerCode(source: string, compiled?: string): string {
  try {
    return `${pageLibrariesHeader(importedLibraries(source))}"use strict";${declaredSources(source)}${compiled ?? compilePageSource(source)}`;
  } catch (error) {
    return `throw new Error(${JSON.stringify(error instanceof Error ? error.message : String(error))});`;
  }
}
