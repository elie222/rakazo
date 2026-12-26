import { z } from "zod";

/** Web Mercator stops here, short of the poles. */
export const PAGE_MAP_MAX_LATITUDE = 85;
export const PAGE_MAP_MIN_ZOOM = 3;
export const PAGE_MAP_MAX_ZOOM = 20;
/** The largest side of one map picture, in CSS pixels. */
export const PAGE_MAP_MAX_SIDE = 640;

/** How many CSS pixels wide the world is at a zoom level. */
export const worldWidth = (zoom: number) => 256 * 2 ** zoom;

/** Web Mercator, with the whole world from 0 to 1. A map is drawn and pinned with this. */
export function webMercator([lat, lng]: [number, number]) {
  const sin = Math.sin((lat * Math.PI) / 180);
  return { x: (lng + 180) / 360, y: 0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI) };
}

const Side = z.coerce.number().int().min(50).max(PAGE_MAP_MAX_SIDE);

/** The one map picture a page asks for. Numbers are coerced so a query string reads the same. */
export const PageMapViewSchema = z.object({
  lat: z.coerce.number().min(-PAGE_MAP_MAX_LATITUDE).max(PAGE_MAP_MAX_LATITUDE),
  lng: z.coerce.number().min(-180).max(180),
  zoom: z.coerce.number().int().min(PAGE_MAP_MIN_ZOOM).max(PAGE_MAP_MAX_ZOOM),
  width: Side,
  height: Side,
  theme: z.enum(["light", "dark"]),
});
export type PageMapView = z.infer<typeof PageMapViewSchema>;

/** The only kind of picture a host sends, and the only kind a page shows. */
export const PAGE_MAP_IMAGE_PREFIX = "data:image/svg+xml,";

/** A map picture as a `data:` URL, with the credit shown beside it. */
export const PageMapPictureSchema = z.object({ image: z.string(), attribution: z.string() });
export type PageMapPicture = z.infer<typeof PageMapPictureSchema>;
