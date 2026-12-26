import { setImmediate } from "node:timers/promises";
import { VectorTile } from "@mapbox/vector-tile";
import type { PageMapView } from "@rakazo/contracts";
import { webMercator, worldWidth } from "@rakazo/contracts";
import { PbfReader } from "pbf";

const PALETTES = {
  light: {
    land: "#ebe8e2",
    green: "#d6e6c8",
    water: "#aad1ea",
    road: "#ffffff",
    major: "#f6c96b",
    text: "#3b3a37",
  },
  dark: {
    land: "#1f2023",
    green: "#22302a",
    water: "#1c4263",
    road: "#4b4d55",
    major: "#7d6a42",
    text: "#d8d8dc",
  },
};
const GREEN = new Set(["wood", "grass", "wetland"]);
/** Each road class, bottom first: width at zoom 14, the zoom it shows from, and its colour. */
const ROADS: Record<string, [number, number, "road" | "major"]> = {
  service: [2, 14, "road"],
  minor: [3.5, 12, "road"],
  tertiary: [5, 11, "road"],
  secondary: [6, 10, "road"],
  primary: [7, 8, "road"],
  trunk: [8, 6, "major"],
  motorway: [9, 5, "major"],
};
/** The kinds of place that are named, most important first. */
const PLACES = ["country", "state", "city", "town", "village", "suburb", "neighbourhood"];
const LABEL_SIZE = 13;
/** Past half the widest road, so nothing cut off here could have shown. */
const MARGIN = 16;

type Point = [number, number];

const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * An SVG of a view, in the projection a page places its pins with, drawn from the OpenMapTiles
 * vector tiles that cover it.
 */
export async function drawMap(
  { lat, lng, zoom, width, height, theme }: PageMapView,
  maxZoom: number,
  tile: (z: number, x: number, y: number) => Promise<Uint8Array>,
): Promise<string> {
  const colors = PALETTES[theme];
  // Tiles of the view's own zoom, where the source has them, so small roads show.
  const z = Math.min(maxZoom, zoom);
  const side = worldWidth(zoom) / 2 ** z;
  const middle = webMercator([lat, lng]);
  const left = middle.x * worldWidth(zoom) - width / 2;
  const top = middle.y * worldWidth(zoom) - height / 2;
  const reads: Promise<{ origin: Point; data: Uint8Array }>[] = [];
  for (let x = Math.floor(left / side); x * side < left + width; x += 1) {
    const first = Math.max(0, Math.floor(top / side));
    for (let y = first; y * side < top + height && y < 2 ** z; y += 1) {
      const origin: Point = [x * side - left, y * side - top];
      // Past the date line the columns start over.
      const column = ((x % 2 ** z) + 2 ** z) % 2 ** z;
      reads.push(tile(z, column, y).then((data) => ({ origin, data })));
    }
  }
  const tiles = await Promise.all(reads);

  const shapes: Record<string, string> = {};
  const places: { name: string; order: number; rank: number; at: Point }[] = [];
  for (const { origin, data } of tiles) {
    // One tile at a time, so a picture does not hold up other requests.
    await setImmediate();
    const { layers } = new VectorTile(new PbfReader(data));
    const features = (name: string) => {
      const layer = layers[name];
      return Array.from({ length: layer?.length ?? 0 }, (_, i) => layer!.feature(i));
    };
    const lines = (feature: ReturnType<typeof features>[number]) =>
      feature
        .loadGeometry()
        .map((line) =>
          line.map(
            ({ x, y }): Point => [
              origin[0] + (x * side) / feature.extent,
              origin[1] + (y * side) / feature.extent,
            ],
          ),
        );
    const add = (key: string, feature: ReturnType<typeof features>[number]) => {
      for (const line of lines(feature)) {
        // Tiles reach well past the view; leaving that off keeps the picture small.
        if (
          line.every(([x]) => x < -MARGIN) ||
          line.every(([x]) => x > width + MARGIN) ||
          line.every(([, y]) => y < -MARGIN) ||
          line.every(([, y]) => y > height + MARGIN)
        ) {
          continue;
        }
        // Whole pixels, without the repeats that leaves.
        const points = line
          .map(([x, y]) => `${Math.round(x)} ${Math.round(y)}`)
          .filter((point, i, all) => point !== all[i - 1])
          .join("L");
        // Type 3 is an area, whose outline closes.
        shapes[key] = `${shapes[key] ?? ""}M${points}${feature.type === 3 ? "Z" : ""}`;
      }
    };

    for (const feature of features("landcover")) {
      if (GREEN.has(String(feature.properties.class))) add("green", feature);
    }
    for (const feature of features("park")) if (feature.type === 3) add("green", feature);
    for (const feature of features("water")) add("water", feature);
    for (const feature of features("transportation")) {
      const road = String(feature.properties.class);
      if (feature.type === 2 && zoom >= (ROADS[road]?.[1] ?? Infinity)) add(road, feature);
    }
    for (const feature of features("place")) {
      // The Latin form of the name, which every reader's fonts can draw.
      const name = feature.properties["name:latin"];
      const order = PLACES.indexOf(String(feature.properties.class));
      // Zoomed out, states are too many to name.
      if (!name || order < 0 || (PLACES[order] === "state" && zoom < 6)) continue;
      const rank = Number(feature.properties.rank ?? Infinity);
      places.push({ name: String(name), order, rank, at: lines(feature)[0]![0]! });
    }
  }

  const taken: number[][] = [];
  const labels = places
    .sort((a, b) => a.order - b.order || a.rank - b.rank)
    .map(({ name, at: [x, y] }) => {
      // A generous estimate, as the reader's font is not known here.
      const half = name.length * LABEL_SIZE * 0.31;
      const box = [x - half, y - LABEL_SIZE, x + half, y + 4] as const;
      // Left out rather than cut off by an edge or written over a more important name.
      if (box[0] < 0 || box[2] > width || box[1] < 0 || box[3] > height) return "";
      if (taken.some((o) => box[0] < o[2]! && box[2] > o[0]! && box[1] < o[3]! && box[3] > o[1]!)) {
        return "";
      }
      taken.push([...box]);
      return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}">${escapeXml(name)}</text>`;
    });

  const fill = (key: "green" | "water") => `<path d="${shapes[key] ?? ""}" fill="${colors[key]}"/>`;
  const stroke = (key: string, color: string, size: number) =>
    `<path d="${shapes[key] ?? ""}" fill="none" stroke="${color}" stroke-width="${size.toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`;
  // Roads widen as the view closes in.
  const grow = Math.min(2.5, Math.max(0.35, 1.45 ** (zoom - 14)));
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="${colors.land}"/>`,
    fill("green"),
    fill("water"),
    ...Object.entries(ROADS).map(([road, [size, , color]]) =>
      stroke(road, colors[color], size * grow),
    ),
    `<g font-family="sans-serif" font-size="${LABEL_SIZE}" text-anchor="middle" fill="${colors.text}" stroke="${colors.land}" stroke-width="3" stroke-linejoin="round" paint-order="stroke">`,
    ...labels,
    "</g></svg>",
  ].join("");
}
