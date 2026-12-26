import type { MapSnapshotProvider } from "@rakazo/adapter-kit";
import { readResponseWithin } from "@rakazo/core";
import { getLogger } from "@rakazo/logging";

/** Tile URLs carry the version of the map data, which a source replaces as it updates. */
const SOURCE_TTL_MS = 60 * 60_000;
const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_TILE_BYTES = 4 * 1024 * 1024;
/** Credit for OpenMapTiles data when a source names none. */
const CREDIT = "© OpenMapTiles © OpenStreetMap contributors";

/**
 * Draws maps from vector tiles in the OpenMapTiles schema, described by the TileJSON at
 * `MAP_TILES_URL`. Undefined, leaving maps off, without one.
 */
export function mapSnapshotFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  request: typeof fetch = fetch,
): MapSnapshotProvider | undefined {
  const url = env.MAP_TILES_URL?.trim();
  if (!url) return undefined;
  if (!URL.canParse(url)) {
    // The value is left out: it can carry a key.
    getLogger().warn("Maps are off; MAP_TILES_URL is not a URL.");
    return undefined;
  }

  // The credit's parser takes a while to load, so that happens now rather than on a first map.
  void import("jsdom");

  async function read(from: string, maxBytes: number, signal: AbortSignal) {
    const response = await request(from, { signal });
    if (!response.ok) throw new Error(`Map source returned ${response.status}`);
    return readResponseWithin(response, {
      maxBytes,
      tooLargeMessage: "Map source response is too large",
      signal,
    });
  }

  async function readSource(signal: AbortSignal) {
    const json = new TextDecoder().decode(await read(url!, MAX_SOURCE_BYTES, signal));
    const { tiles, maxzoom, attribution, scheme } = JSON.parse(json);
    if (scheme === "tms") throw new Error("Map tiles must be numbered XYZ, not TMS");
    const { JSDOM } = await import("jsdom");
    // TileJSON credits are HTML; the page shows their text only.
    const credit = JSDOM.fragment(String(attribution ?? "")).textContent?.trim();
    return {
      template: String(tiles[0]),
      maxZoom: Number(maxzoom ?? 14),
      attribution: credit || CREDIT,
      until: Date.now() + SOURCE_TTL_MS,
    };
  }

  let source: Awaited<ReturnType<typeof readSource>> | undefined;
  return {
    async snapshot(view, signal) {
      if (!source || source.until <= Date.now()) source = await readSource(signal);
      const { template, maxZoom, attribution } = source;
      const { drawMap } = await import("./draw-map.js");
      const svg = await drawMap(view, maxZoom, (z, x, y) => {
        const tile = template.replace("{z}", `${z}`).replace("{x}", `${x}`).replace("{y}", `${y}`);
        return read(tile, MAX_TILE_BYTES, signal);
      });
      return { svg, attribution };
    },
  };
}
