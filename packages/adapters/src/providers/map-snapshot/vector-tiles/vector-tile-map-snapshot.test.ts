import type { PageMapView } from "@rakazo/contracts";
import { PbfWriter } from "pbf";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mapSnapshotFromEnv } from "./vector-tile-map-snapshot.js";

const view: PageMapView = { lat: 0, lng: 180, zoom: 3, width: 512, height: 256, theme: "light" };

/** A tile whose western half is water, encoded as the Mapbox Vector Tile specification has it. */
function halfWater() {
  const tile = new PbfWriter();
  tile.writeMessage(
    3,
    (_, layer) => {
      layer.writeStringField(1, "water");
      layer.writeMessage(
        2,
        (_, feature) => {
          feature.writeVarintField(3, 3);
          // Move to (0, 0), three lines around a 2048 by 4096 rectangle (zigzag deltas), close.
          feature.writePackedVarint(4, [9, 0, 0, 26, 4096, 0, 0, 8192, 4095, 0, 15]);
        },
        null,
      );
      layer.writeVarintField(5, 4096);
      layer.writeVarintField(15, 2);
    },
    null,
  );
  return tile.finish();
}

function source(tile: Uint8Array = halfWater(), scheme?: string) {
  const requested: string[] = [];
  const provider = mapSnapshotFromEnv({ MAP_TILES_URL: "https://tiles.test/map" }, async (url) => {
    requested.push(String(url));
    if (!String(url).endsWith("/map")) return new Response(new Uint8Array(tile));
    return Response.json({
      scheme,
      tiles: [`https://tiles.test/${requested.length}/{z}/{x}/{y}`],
      attribution: '<a href="https://x.test">&copy; Test Tiles</a> <script>alert(1)</script>',
    });
  })!;
  return { provider, requested, signal: new AbortController().signal };
}

afterEach(() => vi.useRealTimers());

describe("vector tile map snapshot", () => {
  it("is off without a tile source", () => {
    expect(mapSnapshotFromEnv({})).toBeUndefined();
    expect(mapSnapshotFromEnv({ MAP_TILES_URL: "tiles" })).toBeUndefined();
  });

  it("draws tiles where the page's pin math expects them, wrapping at the date line", async () => {
    const { provider, requested, signal } = source();
    const { svg } = await provider.snapshot(view, signal);
    // At zoom 3 a tile is 256 pixels wide; the date line is the middle.
    expect(requested.slice(1).sort()).toEqual(
      ["0/3", "0/4", "7/3", "7/4"].map((tile) => `https://tiles.test/1/3/${tile}`),
    );
    const { data, info } = await sharp(Buffer.from(svg))
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([512, 256]);
    const at = (x: number) => [...data.subarray((50 * info.width + x) * 3).subarray(0, 3)];
    const water = [0xaa, 0xd1, 0xea];
    const land = [0xeb, 0xe8, 0xe2];
    // West of the date line is the last column's eastern half, east of it the first's western.
    expect([at(192), at(320)]).toEqual([land, water]);
  });

  it("gives the source's credit as text, and reads the source again after an hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { provider, requested, signal } = source();
    const { attribution } = await provider.snapshot(view, signal);
    expect(attribution).toBe("© Test Tiles alert(1)");
    await provider.snapshot(view, signal);
    vi.advanceTimersByTime(60 * 60_000);
    await provider.snapshot(view, signal);
    expect(requested.filter((url) => url.endsWith("/map"))).toHaveLength(2);
  });

  it("refuses a tile over the size limit, and rows numbered from the south", async () => {
    const big = source(new Uint8Array(4 * 1024 * 1024 + 1));
    await expect(big.provider.snapshot(view, big.signal)).rejects.toThrow("too large");
    const tms = source(halfWater(), "tms");
    await expect(tms.provider.snapshot(view, tms.signal)).rejects.toThrow("XYZ");
  });
});
