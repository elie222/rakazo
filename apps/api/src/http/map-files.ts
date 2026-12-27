import {
  cancelResponseBody,
  deadlineSignal,
  readResponseWithin,
  stripHtmlTags,
} from "@rakazo/core";
import { PAGE_MAP_FILES_PATH } from "@rakazo/core/page-viewer";
import { getLogger } from "@rakazo/logging";
import type { Context, Hono } from "hono";
import { compress } from "hono/compress";
import { loadMapRuntime, sendScript } from "./script-assets.js";
import { throttleKey, windowCounter } from "./window-counter.js";

const MINUTE_MS = 60_000;
/**
 * Scrolling through a page with twenty maps reads some 310 files. A page chooses which tiles it
 * reads, so every tile can carry a few letters to the map server: little more than reading needs.
 * The day is for everyone behind one address, such as an office.
 */
const FILES_PER_IP_PER_MINUTE = 400;
const FILES_PER_IP_PER_DAY = 10_000;
const TIMEOUT_MS = 10_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Tile addresses carry the version of the map data, which a source replaces as it updates. */
const STYLE_TTL_MS = 60 * MINUTE_MS;
/** The other kinds hold a picture, film or drawing of their own, and are left out. */
const TILE_SOURCES = new Set(["vector", "raster", "raster-dem"]);
const MAX_REDIRECTS = 3;
const MAX_CREDIT_LENGTH = 1000;
/** What a style without a font of its own is drawn in. */
const DEFAULT_FONTS = ["Open Sans Regular", "Arial Unicode MS Regular"];
const PUBLIC = "public, max-age=86400";
const HEADERS = { "x-content-type-options": "nosniff" };

type Style = {
  /** The style with every address replaced by a name `fileUrl` knows. */
  shown: string;
  /** Tile address templates and zoom levels by source. */
  tiles: Map<string, { address: string; minzoom: number; maxzoom: number }>;
  /** Font lists the style draws with, and their address template. */
  fonts: Set<string>;
  glyphs?: string;
  /** Sign pictures by the style's name for them. */
  signs: Map<string, string>;
};

/** Where one of the style's files is; undefined for anything the style does not name. */
export function fileUrl(style: Style, [kind, name = "", ...rest]: string[]): string | undefined {
  if (kind === "tile" && rest.length === 3) {
    const source = style.tiles.get(name);
    if (!source || !rest.every((part) => /^(0|[1-9]\d{0,7})$/.test(part))) return undefined;
    const [z, x, y] = rest.map(Number) as [number, number, number];
    const drawn = z >= source.minzoom && z <= source.maxzoom;
    if (!drawn || x >= 2 ** z || y >= 2 ** z) return undefined;
    return source.address.replace("{z}", `${z}`).replace("{x}", `${x}`).replace("{y}", `${y}`);
  }
  if (kind === "font" && rest.length === 1 && style.glyphs && style.fonts.has(name)) {
    const start = Number(/^(\d{1,5})-\d{1,5}$/.exec(rest[0]!)?.[1]);
    if (!(start % 256 === 0 && start < 65_536)) return undefined;
    return style.glyphs
      .replace("{fontstack}", encodeURIComponent(name))
      .replace("{range}", `${start}-${start + 255}`);
  }
  if (kind === "signs" && rest.length === 0) {
    const [, sign = "", ending] = /^(.*?)((?:@2x)?\.(?:json|png))$/.exec(name) ?? [];
    const base = style.signs.get(sign);
    if (!base || !ending) return undefined;
    const url = new URL(base);
    url.pathname += ending;
    return url.href;
  }
  return undefined;
}

/** Every font list written anywhere in a style value, alone or inside an expression. */
function fontLists(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  if (value.length > 0 && value.every((item) => typeof item === "string")) return [value.join(",")];
  return value.flatMap(fontLists);
}

/** A map credit as text: its links stay behind. */
const creditText = (credit: string) =>
  stripHtmlTags(credit)
    .replace(/\S*:\/\/\S*/g, "")
    .trim()
    .slice(0, MAX_CREDIT_LENGTH);

type Layer = {
  id: string;
  type: string;
  source?: string;
  "source-layer"?: string;
  minzoom?: number;
  maxzoom?: number;
  filter?: unknown;
  layout?: Record<string, unknown>;
  paint?: Record<string, unknown>;
};

/** Reads a style and its sources, and keeps their addresses here instead of in the page. */
async function loadStyle(
  address: string,
  theme: string,
  read: (url: string) => Promise<Uint8Array<ArrayBuffer>>,
): Promise<Style> {
  const json = async (url: string) => JSON.parse(new TextDecoder().decode(await read(url)));
  const style = await json(address);
  const tiles: Style["tiles"] = new Map();
  const signs: Style["signs"] = new Map();
  const credits = new Set<string>();
  const sources: Record<string, unknown> = {};
  // Only what is known to hold no address is passed on, because one can carry the operator's key.
  for (const [name, written] of Object.entries<Record<string, unknown>>(style.sources)) {
    if (!TILE_SOURCES.has(String(written.type))) continue;
    const { url, ...own } = written;
    const listed = typeof url === "string" ? await json(new URL(url, address).href) : {};
    const source = { ...listed, ...own };
    if (!Array.isArray(source.tiles)) continue;
    if (source.attribution) credits.add(creditText(String(source.attribution)));
    const { type, bounds, scheme, tileSize, encoding } = source;
    const [minzoom, maxzoom] = [Number(source.minzoom ?? 0), Number(source.maxzoom ?? 22)];
    tiles.set(name, {
      address: new URL(String(source.tiles[0]), address).href.replace(/%7B(\w)%7D/gi, "{$1}"),
      minzoom,
      maxzoom,
    });
    sources[name] = {
      ...{ type, minzoom, maxzoom, bounds, scheme, tileSize, encoding },
      tiles: [`map://${theme}/tile/${encodeURIComponent(name)}/{z}/{x}/{y}`],
    };
  }
  const layers = (style.layers as Layer[]).flatMap((layer) => {
    if (layer.source !== undefined && !tiles.has(layer.source)) return [];
    const { id, type, source, minzoom, maxzoom, filter, layout, paint } = layer;
    const own = { id, type, source, "source-layer": layer["source-layer"], minzoom, maxzoom };
    const shown = { ...own, filter, layout, paint };
    return JSON.stringify(shown).includes("://") ? [] : [shown];
  });
  const listedSigns: { id: string; url: string }[] =
    typeof style.sprite === "string"
      ? [{ id: "default", url: style.sprite }]
      : (style.sprite ?? []);
  for (const { id, url } of listedSigns) signs.set(id, new URL(url, address).href);
  const glyphs = typeof style.glyphs === "string" ? style.glyphs : undefined;
  return {
    tiles,
    signs,
    fonts: new Set(
      layers.flatMap(({ layout }) =>
        layout?.["text-field"] ? fontLists(layout["text-font"] ?? DEFAULT_FONTS) : [],
      ),
    ),
    glyphs,
    shown: JSON.stringify({
      version: 8,
      sources,
      layers,
      sprite: listedSigns.map(({ id }) => ({
        id,
        url: `map://${theme}/signs/${encodeURIComponent(id)}`,
      })),
      glyphs: glyphs && `map://${theme}/font/{fontstack}/{range}`,
      metadata: { attribution: [...credits].join(" ") },
    }),
  };
}

/**
 * The files a page's street map is drawn from, read from the operator's map server
 * (`MAP_STYLE_URL`). A page asks for a numbered tile, or for a font or sign the style names, so it
 * can neither send text to that server nor reach another one.
 */
export function mountMapFiles(
  app: Hono,
  clientIp: (c: Context) => string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
) {
  const files = windowCounter(MINUTE_MS);
  const dayFiles = windowCounter(24 * 60 * MINUTE_MS);
  const light = env.MAP_STYLE_URL?.trim();
  const addresses = new Map(
    light ? Object.entries({ light, dark: env.MAP_STYLE_DARK_URL?.trim() || light }) : [],
  );
  if ([...addresses.values()].some((address) => !URL.canParse(address))) {
    // The value is left out: it can carry a key.
    getLogger().warn("Maps are off; MAP_STYLE_URL or MAP_STYLE_DARK_URL is not a URL.");
    addresses.clear();
  }

  /** A file of the map server at `origin`; undefined when it has none there. */
  async function read(from: string, origin: string, signal: AbortSignal) {
    let url = new URL(from);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (url.origin !== origin) throw new Error("A map file is on another server");
      const response = await request(url, { redirect: "manual", signal });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        cancelResponseBody(response);
        url = new URL(location, url);
        continue;
      }
      if (response.status === 404 || response.status === 204) {
        cancelResponseBody(response);
        return undefined;
      }
      if (!response.ok) {
        cancelResponseBody(response);
        throw new Error(`The map server returned ${response.status}`);
      }
      return new Uint8Array(
        await readResponseWithin(response, {
          maxBytes: MAX_FILE_BYTES,
          tooLargeMessage: "A map file is too large",
          signal,
        }),
      );
    }
    throw new Error("The map server redirects too often");
  }

  const styles = new Map<string, { loaded: Promise<Style>; until: number }>();
  function styleOf(theme: string, address: string): Promise<Style> {
    const known = styles.get(theme);
    if (known && known.until > Date.now()) return known.loaded;
    const signal = deadlineSignal(TIMEOUT_MS);
    const { origin } = new URL(address);
    const loaded = loadStyle(address, theme, async (url) => {
      const body = await read(url, origin, signal);
      if (!body) throw new Error("The map style or one of its sources is missing");
      return body;
    });
    styles.set(theme, { loaded, until: Date.now() + STYLE_TTL_MS });
    loaded.catch(() => styles.delete(theme));
    return loaded;
  }

  // Tiles arrive unpacked and the library is large, so everything is packed again here.
  app.get(PAGE_MAP_FILES_PATH, compress({ contentTypeFilter: () => true }), async (c) => {
    const reader = throttleKey(clientIp(c));
    const tooMany = (seconds: string) =>
      c.json({ error: "Too many requests" }, 429, { ...HEADERS, "retry-after": seconds });
    if (files(reader) > FILES_PER_IP_PER_MINUTE) return tooMany("60");
    if (dayFiles(reader) > FILES_PER_IP_PER_DAY) return tooMany("86400");
    const missing = () => c.json({ error: "Not found" }, 404, HEADERS);
    const [first = "", ...path] = (c.req.query("file") ?? "").split("/").map(decodeName);
    if (addresses.size === 0) return missing();
    if (first === "library") return sendScript(c, await loadMapRuntime());
    const address = addresses.get(first);
    if (!address) return missing();
    try {
      const style = await styleOf(first, address);
      if (path.length === 0) {
        return c.body(style.shown, 200, {
          ...HEADERS,
          "content-type": "application/json",
          "cache-control": "public, max-age=3600",
        });
      }
      const url = fileUrl(style, path);
      if (!url) return missing();
      const body = await read(url, new URL(address).origin, deadlineSignal(TIMEOUT_MS));
      // Open sea has no tile at many servers, and an empty one draws the same.
      return c.body(body ?? new Uint8Array(), 200, {
        ...HEADERS,
        "content-type": "application/octet-stream",
        "cache-control": PUBLIC,
      });
    } catch (error) {
      getLogger().warn("map file failed", {
        reason: error instanceof Error ? error.message : "unknown",
      });
      return c.json({ error: "The map is unavailable" }, 502, HEADERS);
    }
  });
}

function decodeName(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return "";
  }
}
