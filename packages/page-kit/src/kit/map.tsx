import type { PageMapPicture, PageMapView } from "@rakazo/contracts";
import {
  PAGE_MAP_IMAGE_PREFIX,
  PAGE_MAP_MAX_LATITUDE,
  PAGE_MAP_MAX_SIDE,
  PAGE_MAP_MAX_ZOOM,
  PAGE_MAP_MIN_ZOOM,
  webMercator,
  worldWidth,
} from "@rakazo/contracts";
import type { CSSProperties, PointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { Rows } from "./data.js";
import { useWidth } from "./dataviz/shared.js";
import { hostMessage } from "./host-messages.js";
import { objectItems } from "./items.js";
import { useWords } from "./labels.js";
import { Legend } from "./text.js";
import { useTheme } from "./theme.js";

type LatLng = [number, number];
type Marker = {
  lat: number;
  lng: number;
  label?: string;
  number?: number;
  category?: string;
  detail?: string;
};
type MapProps = {
  center?: LatLng;
  zoom?: number;
  height?: number;
  markers?: Marker[];
  legend?: boolean;
  routes?: { points: LatLng[] }[];
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const isPoint = (point: unknown): point is LatLng =>
  Array.isArray(point) &&
  typeof point[0] === "number" &&
  typeof point[1] === "number" &&
  Math.abs(point[0]) <= PAGE_MAP_MAX_LATITUDE &&
  Math.abs(point[1]) <= 180;

/** The short way round, so places either side of the date line stay neighbours. */
const wrap = (dx: number) => dx - Math.round(dx);

function unproject(x: number, y: number): LatLng {
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
  return [clamp(lat, -PAGE_MAP_MAX_LATITUDE, PAGE_MAP_MAX_LATITUDE), wrap(x - 0.5) * 360];
}

/** The asked view, or the one that holds every point. */
function frame(points: LatLng[], width: number, height: number, center?: LatLng, zoom?: number) {
  let middle = center;
  const spots = points.map(webMercator);
  const first = spots[0];
  if (!middle && first) {
    const xs = spots.map((spot) => first.x + wrap(spot.x - first.x));
    const ys = spots.map((spot) => spot.y);
    const x = (Math.min(...xs) + Math.max(...xs)) / 2;
    const y = (Math.min(...ys) + Math.max(...ys)) / 2;
    middle = unproject(x, y);
  }
  if (!middle) return undefined;
  const at = webMercator(middle);
  const reach = (span: number, room: number) =>
    Math.log2(Math.max(room - 96, 48) / (2 * span * worldWidth(0)));
  const dx = Math.max(0, ...spots.map((spot) => Math.abs(wrap(spot.x - at.x))));
  const dy = Math.max(0, ...spots.map((spot) => Math.abs(spot.y - at.y)));
  // Too spread out for any picture: the list shows every place instead.
  const widest = worldWidth(PAGE_MAP_MIN_ZOOM);
  if (!Number.isFinite(zoom) && (2 * dx * widest > width || 2 * dy * widest > height)) {
    return undefined;
  }
  const fit = Math.min(16, reach(dx, width), reach(dy, height));
  const level = Number.isFinite(zoom) ? Math.round(zoom!) : Math.floor(fit);
  return {
    lat: middle[0],
    lng: middle[1],
    zoom: clamp(level, PAGE_MAP_MIN_ZOOM, PAGE_MAP_MAX_ZOOM),
  };
}

/** A press on the map: where it began, how far it has moved, and the card's size. */
type Drag = { from: [number, number]; by: [number, number]; width: number; height: number };

/** Where the reader moved the map, for as long as it shows these places and routes. */
type Camera = { places: string; center?: LatLng; zoom?: number };

/** The host's picture of a view. The last one stays up until the next arrives. */
function usePicture(
  view: PageMapView | undefined,
  camera: Camera,
  setCamera: (camera: Camera) => void,
) {
  const [shown, setShown] = useState<
    PageMapPicture & { view: PageMapView; key: string; camera: Camera }
  >();
  const key = view && JSON.stringify(view);
  const last = useRef(shown);
  last.current = shown;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the camera matters only with its view.
  useEffect(() => {
    if (!key) return;
    // The picture on screen is of this view, so of these places too.
    if (key === last.current?.key) return setShown({ ...last.current, camera });
    const asked = JSON.parse(key) as PageMapView;
    // Random, so an answer meant for the page before a reload draws nothing here.
    const id = Math.random().toString(36).slice(2);
    function answer(event: MessageEvent) {
      const data = hostMessage(event);
      if (data?.type !== "rakazo-page:map-answer" || data.id !== id) return;
      const { image } = data;
      if (typeof image !== "string" || !image.startsWith(PAGE_MAP_IMAGE_PREFIX)) {
        // A picture of other places could leave new ones off it, so the list comes back.
        if (last.current?.camera.places !== camera.places) return setShown(undefined);
        return setCamera(last.current.camera);
      }
      const attribution = String(data.attribution);
      setShown({ view: asked, key: key!, camera, image, attribution });
    }
    window.addEventListener("message", answer);
    window.parent?.postMessage({ type: "rakazo-page:map", id, view: asked }, "*");
    return () => window.removeEventListener("message", answer);
  }, [key, camera.places]);
  return key ? shown : undefined;
}

/**
 * Places on a street map. The sandbox loads nothing, so the host sends one picture per view and
 * the pins are drawn over it. Without a picture the places are a list.
 */
export function PlaceMap({ center, zoom, height = 360, markers, legend = true, routes }: MapProps) {
  const words = useWords();
  const theme = useTheme().kind;
  const { ref, width } = useWidth(0);
  const [moved, setMoved] = useState<Camera>({ places: "" });
  const [drag, setDrag] = useState<Drag>();
  const [open, setOpen] = useState<number>();
  const places = objectItems(markers).filter((place) => isPoint([place.lat, place.lng]));
  const lines = objectItems(routes).map((route) =>
    (Array.isArray(route.points) ? route.points : []).filter(isPoint),
  );
  const categories = [...new Set(places.flatMap((place) => place.category || []))];

  const points = [...places.map((place): LatLng => [place.lat, place.lng]), ...lines.flat()];
  const drawn = JSON.stringify(points);
  const camera = moved.places === drawn ? moved : { places: drawn };

  let view: PageMapView | undefined;
  if (width > 0) {
    // In steps, so dragging a window edge does not ask for a picture per pixel.
    const across = clamp(Math.ceil(width / 40) * 40, 200, PAGE_MAP_MAX_SIDE);
    const tall = clamp(Number(height) || 360, 160, PAGE_MAP_MAX_SIDE);
    const down = clamp(Math.round((tall * across) / width), 50, PAGE_MAP_MAX_SIDE);
    const framed = frame(points, across, down, isPoint(center) ? center : undefined, zoom);
    if (framed) {
      const [lat, lng] = camera.center ?? [framed.lat, framed.lng];
      view = { lat, lng, zoom: camera.zoom ?? framed.zoom, width: across, height: down, theme };
    }
  }
  const shown = usePicture(view, camera, setMoved);

  const named = places.map((place, index) => {
    // The legend's colours, in its order.
    const tone = (Math.max(0, categories.indexOf(place.category ?? "")) % 5) + 1;
    return {
      ...place,
      number: Number.isFinite(place.number) ? place.number! : index + 1,
      name: String(place.label || `${place.lat}, ${place.lng}`),
      tone,
    };
  });

  /** Where a coordinate falls on the picture, in percent. */
  function onPicture(point: LatLng, of: PageMapView) {
    const at = webMercator(point);
    const middle = webMercator([of.lat, of.lng]);
    const world = worldWidth(of.zoom);
    return {
      x: 50 + (wrap(at.x - middle.x) * world * 100) / of.width,
      y: 50 + ((at.y - middle.y) * world * 100) / of.height,
    };
  }

  // Until the picture of a moved view arrives, the old one is held where the reader put it.
  const held =
    view && shown && view.zoom === shown.view.zoom
      ? onPicture([view.lat, view.lng], shown.view)
      : { x: 50, y: 50 };
  const shift = { x: 50 - held.x, y: 50 - held.y };
  const slide = () => ({ translate: `${shift.x}% ${shift.y}%` });

  /** How far the pointer has moved since it went down, in the card's pixels. */
  const travel = (event: PointerEvent, from: [number, number]): [number, number] => [
    event.clientX - from[0],
    event.clientY - from[1],
  ];
  if (drag && shown) {
    shift.x += (drag.by[0] * 100) / drag.width;
    shift.y += (drag.by[1] * 100) / drag.height;
  }

  function drop(event: PointerEvent<HTMLDivElement>) {
    if (!drag || !view || !shown) return;
    setDrag(undefined);
    const [dx, dy] = travel(event, drag.from);
    // A press that barely moves is a tap on the map, which closes the popup.
    if (Math.hypot(dx, dy) < 4) return setOpen(undefined);
    // Card pixels to the world's width, at the scale of the picture being dragged.
    const scale = shown.view.width / event.currentTarget.clientWidth / worldWidth(shown.view.zoom);
    const at = webMercator([view.lat, view.lng]);
    setMoved({ ...camera, center: unproject(at.x - dx * scale, at.y - dy * scale) });
  }

  /** A route's vertices on the picture, each the short way from the one before. */
  function routeOnPicture(line: LatLng[], of: PageMapView) {
    const world = (worldWidth(of.zoom) * 100) / of.width;
    let last = 50;
    const spots = line.map((point) => {
      const { x, y } = onPicture(point, of);
      last = x - Math.round((x - last) / world) * world;
      return { x: last, y };
    });
    // The copies either side too, for a route that leaves one edge of the world for the other.
    return [-world, 0, world].map((shift) =>
      spots.map(({ x, y }) => `${x + shift},${y}`).join(" "),
    );
  }

  function zoomBy(step: number) {
    if (!view) return;
    setMoved({ ...camera, zoom: clamp(view.zoom + step, PAGE_MAP_MIN_ZOOM, PAGE_MAP_MAX_ZOOM) });
    setOpen(undefined);
  }

  return (
    <div ref={ref} className="rk-map">
      {shown ? (
        <figure>
          <div
            className="rk-map-card"
            style={{ aspectRatio: `${shown.view.width} / ${shown.view.height}` }}
            data-dragging={drag ? true : undefined}
            onPointerDown={(event) => {
              const on = event.target as Element;
              if (event.button !== 0 || on.closest("button,.rk-map-popup")) return;
              // Keeps the focused pin, and so its popup, through a drag.
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
              const { clientWidth: width, clientHeight: height } = event.currentTarget;
              setDrag({ from: [event.clientX, event.clientY], by: [0, 0], width, height });
            }}
            onPointerMove={(event) => {
              if (drag) setDrag({ ...drag, by: travel(event, drag.from) });
            }}
            onPointerUp={drop}
            onPointerCancel={() => setDrag(undefined)}
          >
            <img src={shown.image} alt="" style={slide()} />
            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
              style={slide()}
            >
              {lines.map((line, index) => (
                <g key={index}>
                  {routeOnPicture(line, shown.view).map((points, copy) => (
                    <polyline key={copy} points={points} />
                  ))}
                </g>
              ))}
            </svg>
            {named.map((place, index) => {
              const on = onPicture([place.lat, place.lng], shown.view);
              const at = { x: on.x + shift.x, y: on.y + shift.y };
              if (at.x < 0 || at.x > 100 || at.y < 0 || at.y > 100) return null;
              // Near a side, the label and popup lean inwards so the card does not cut them.
              const lean = at.x < 30 || at.x > 70 ? at.x : 50;
              return (
                <div
                  key={index}
                  className="rk-map-place"
                  data-open={open === index || undefined}
                  style={
                    { left: `${at.x}%`, top: `${at.y}%`, "--lean": `${lean}%` } as CSSProperties
                  }
                >
                  <button
                    type="button"
                    className="rk-map-pin"
                    style={{
                      background: `var(--rk-c${place.tone})`,
                      color: `var(--rk-on-c${place.tone})`,
                    }}
                    aria-label={[place.number, place.name, place.category, place.detail]
                      .filter(Boolean)
                      .join(", ")}
                    aria-expanded={open === index}
                    onClick={(event) => {
                      // Safari does not focus a clicked button, and leaving it closes the popup.
                      event.currentTarget.focus();
                      setOpen(open === index ? undefined : index);
                    }}
                    onBlur={() => setOpen(undefined)}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape" || open !== index) return;
                      event.preventDefault();
                      setOpen(undefined);
                    }}
                  >
                    {place.number}
                  </button>
                  {open === index ? (
                    <div
                      className="rk-map-popup"
                      role="status"
                      dir="auto"
                      data-below={at.y < 22 || undefined}
                    >
                      <b>{place.name}</b>
                      <div>
                        <span>{place.category}</span>
                        <span>{place.detail}</span>
                      </div>
                    </div>
                  ) : null}
                  {place.label ? (
                    <span className="rk-map-label" dir="auto" aria-hidden="true">
                      {place.label}
                    </span>
                  ) : null}
                </div>
              );
            })}
            <div className="rk-map-zoom">
              <button type="button" aria-label={words.t("zoomIn")} onClick={() => zoomBy(1)}>
                +
              </button>
              <button type="button" aria-label={words.t("zoomOut")} onClick={() => zoomBy(-1)}>
                −
              </button>
            </div>
          </div>
          <figcaption>{shown.attribution}</figcaption>
        </figure>
      ) : (
        <Rows
          rows={named.map((place) => ({
            lead: place.number,
            title: place.name,
            detail: place.detail,
            meta: place.category,
          }))}
        />
      )}
      {shown && legend !== false ? <Legend names={categories} dots /> : null}
    </div>
  );
}

export const MAP_CSS = `
.rk-map{display:flex;flex-direction:column;gap:.5rem;min-width:0}
.rk-map figure{margin:0;break-inside:avoid}
.rk-map .rk-legend-dot{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.rk-map figcaption{margin-top:.25rem;text-align:end;font-size:.75rem;line-height:1rem;color:var(--rk-tertiary)}
.rk-map-card{position:relative;overflow:hidden;border-radius:12px;background:var(--rk-fill);direction:ltr;isolation:isolate;touch-action:pan-y;cursor:grab;user-select:none;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.rk-map-card[data-dragging]{cursor:grabbing}
.rk-map-card>img,.rk-map-card>svg{position:absolute;inset:0;width:100%;height:100%}
.rk-map-card>svg{pointer-events:none;fill:none;stroke:var(--rk-c1);stroke-width:3;stroke-linejoin:round;stroke-linecap:round}
.rk-map-card>svg polyline{vector-effect:non-scaling-stroke}
.rk-map-place{position:absolute;width:0;height:0}
.rk-map-place[data-open]{z-index:1}
.rk-map-pin{position:absolute;translate:-50% -50%;display:flex;align-items:center;justify-content:center;min-width:28px;height:28px;padding:0 4px;border:2px solid var(--card);border-radius:999px;font:600 .8125rem/1 var(--rk-font);box-shadow:var(--rk-card-shadow);cursor:pointer}
.rk-map-label,.rk-map-popup,.rk-map-zoom{background:var(--card);color:var(--foreground);box-shadow:var(--rk-card-shadow)}
.rk-map-label,.rk-map-popup{position:absolute;translate:calc(-1 * var(--lean)) 0;width:max-content;max-width:14rem;border-radius:8px;font-size:.75rem;line-height:1rem;overflow-wrap:anywhere}
.rk-map-label{top:20px;padding:2px 8px;pointer-events:none}
.rk-map-popup{bottom:22px;z-index:1;display:flex;flex-direction:column;padding:8px 12px;text-align:start;font-size:.8125rem}
.rk-map-popup[data-below]{bottom:auto;top:20px}
.rk-map-popup div{display:flex;flex-wrap:wrap;column-gap:.5rem;color:var(--rk-secondary)}
.rk-map-place[data-open] .rk-map-label{display:none}
.rk-map-place[data-open] .rk-map-pin{border-color:var(--foreground)}
.rk-map-label::before,.rk-map-popup::before{content:"";position:absolute;left:calc(var(--lean) - 4px);border:4px solid transparent}
.rk-map-label::before,.rk-map-popup[data-below]::before{bottom:100%;border-bottom-color:var(--card)}
.rk-map-popup:not([data-below])::before{top:100%;border-top-color:var(--card)}
.rk-map-zoom{position:absolute;top:8px;right:8px;z-index:2;display:flex;flex-direction:column;border-radius:10px;overflow:hidden}
[dir="rtl"] .rk-map-zoom{right:auto;left:8px}
.rk-map-zoom button{width:32px;height:32px;border:0;background:none;color:inherit;font:500 1.125rem/1 var(--rk-font);cursor:pointer}
.rk-map-zoom button+button{border-top:1px solid var(--rk-hairline)}
.rk-map button:focus-visible{outline:2px solid var(--rk-accent);outline-offset:2px}
@media print{.rk-map-zoom{display:none}.rk-map figure{max-width:700px}}
`;
