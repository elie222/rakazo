import { PAGE_MAP_MAX_LATITUDE } from "@rakazo/contracts";
import type { Map as StreetMap, StyleSpecification } from "maplibre-gl";
import { useEffect, useRef, useState } from "react";
// Types only: the library is sent to the page when it first shows a map.
import type {} from "../map-runtime.js";
import { Rows } from "./data.js";
import { hostMessage } from "./host-messages.js";
import { objectItems } from "./items.js";
import type { Words } from "./labels.js";
import { useWords } from "./labels.js";
import { Legend } from "./text.js";

type LatLng = [number, number];
type LngLat = [number, number];
type Marker = {
  lat?: number;
  lng?: number;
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

const INCOMPLETE = "rakazo-map-incomplete";

/** One of the map's files. The sandbox loads nothing, so the host reads it from the server. */
function readMapFile(file: string): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    // Random, so an answer meant for the page before a reload is not taken for this one.
    const id = Math.random().toString(36).slice(2);
    window.addEventListener("message", function answer(event) {
      const data = hostMessage(event);
      if (data?.type !== "rakazo-page:map-answer" || data.id !== id) return;
      window.removeEventListener("message", answer);
      const { body } = data;
      if (body instanceof ArrayBuffer) return resolve(body);
      // The phone's bridge carries text only.
      if (typeof body === "string") {
        return resolve(Uint8Array.from(atob(body), (char) => char.charCodeAt(0)).buffer);
      }
      // A server without maps is no fault to tell the reader about.
      if (!data.off) window.dispatchEvent(new Event(INCOMPLETE));
      reject(new Error("The map is unavailable"));
    });
    window.parent?.postMessage({ type: "rakazo-page:map", id, file }, "*");
  });
}
const readText = async (file: string) => new TextDecoder().decode(await readMapFile(file));

let library: Promise<NonNullable<Window["RakazoMap"]>> | undefined;
function loadLibrary() {
  library ??= readText("library").then((code) => {
    const script = document.createElement("script");
    script.textContent = code;
    document.head.append(script);
    const loaded = window.RakazoMap!;
    loaded.addProtocol("map", async ({ url, type }) => {
      const file = url.slice("map://".length);
      return { data: type === "json" ? JSON.parse(await readText(file)) : await readMapFile(file) };
    });
    return loaded;
  });
  return library;
}

/** Map credits are written as HTML; only their text is shown. */
function creditOf(style: StyleSpecification) {
  const { attribution } = style.metadata as { attribution: string };
  return new DOMParser().parseFromString(attribution, "text/html").body.textContent;
}

/** The style with places named in the page's language where the map knows that name. */
function inLanguage(style: StyleSpecification, tag: string): StyleSpecification {
  const { language, script } = new Intl.Locale(tag).maximize();
  const names = [`name:${language}-${script}`, `name:${language}`, `name_${language}`];
  const layers = style.layers.map((layer) => {
    const field = layer.type === "symbol" ? layer.layout?.["text-field"] : undefined;
    // Road numbers and house numbers stay as they are.
    if (!field || !/["{]name/.test(JSON.stringify(field))) return layer;
    const other = typeof field === "string" ? ["get", "name"] : field;
    const local = ["coalesce", ...names.map((name) => ["get", name]), other];
    return { ...layer, layout: { ...layer.layout, "text-field": local } } as typeof layer;
  });
  return { ...style, layers };
}

/** The smallest box around the points, over the date line where that is shorter. */
export function around(points: LatLng[]): [LngLat, LngLat] {
  const lats = points.map(([lat]) => lat);
  const lngs = points.map(([, lng]) => lng).sort((a, b) => a - b);
  let west = lngs[0]!;
  let gap = west + 360 - lngs.at(-1)!;
  lngs.forEach((lng, index) => {
    const open = lng - (lngs[index - 1] ?? lng);
    if (open > gap) [gap, west] = [open, lng];
  });
  return [
    [west, Math.min(...lats)],
    // Rounding must not put the east end before the west one: that is the whole world.
    [west + Math.max(0, 360 - gap), Math.max(...lats)],
  ];
}

/** A route's stretches, each the short way round. */
const stretches = (line: LatLng[]): LngLat[][] =>
  line.slice(1).map(([lat, lng], index) => {
    const [fromLat, from] = line[index]!;
    return [
      [from, fromLat],
      [lng - Math.round((lng - from) / 360) * 360, lat],
    ];
  });

/** One finger moving up or down scrolls the page past the map, which would otherwise keep it. */
function letPageScroll(box: HTMLElement) {
  let from: Touch | undefined;
  let scrolls: boolean | undefined;
  box.addEventListener(
    "touchstart",
    (event) => {
      from = event.touches[0];
      scrolls = undefined;
    },
    { capture: true, passive: true },
  );
  box.addEventListener(
    "touchmove",
    (event) => {
      const to = event.touches[0];
      if (!from || !to || event.touches.length > 1) return;
      const across = Math.abs(to.clientX - from.clientX);
      const down = Math.abs(to.clientY - from.clientY);
      if (across !== down) scrolls ??= down > across;
      if (scrolls) event.stopPropagation();
    },
    { capture: true, passive: true },
  );
}

/** How many maps stay drawn off the screen too: phones drop the oldest of about eight. */
const DRAWN_MAPS = 6;
const maps = new Map<Element, (near: boolean) => void>();
const onScreen = new Set<Element>();
let lastSeen: Element[] = [];

/** The maps on the screen are drawn, and those nearest to them up to the number kept. */
function chooseMaps() {
  if (onScreen.size > 0) lastSeen = [...onScreen];
  const from = lastSeen.map((map) => map.getBoundingClientRect().top);
  const away = [...maps.keys()].map((map) => {
    const { top, height } = map.getBoundingClientRect();
    return { map, by: height ? Math.min(...from.map((at) => Math.abs(top - at))) : Infinity };
  });
  away.sort((a, b) => a.by - b.by);
  away.forEach(({ map }, index) => {
    maps.get(map)!(index < DRAWN_MAPS || onScreen.has(map));
  });
}

let screen: IntersectionObserver | undefined;
function watchMap(map: Element, setNear: (near: boolean) => void) {
  screen ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) onScreen.add(target);
      else onScreen.delete(target);
    }
    chooseMaps();
  });
  maps.set(map, setNear);
  screen.observe(map);
  return () => {
    screen?.unobserve(map);
    maps.delete(map);
    onScreen.delete(map);
    chooseMaps();
  };
}

type Place = Marker & { point?: LatLng; number: number; name: string; tone: number };
type View = { center: LngLat; zoom: number };
type Shown = { places: Place[]; lines: LatLng[][]; center?: LatLng; zoom?: number };

const lngLat = ([lat, lng]: LatLng): LngLat => [lng, lat];

function createMap(box: HTMLElement, style: StyleSpecification, words: Words) {
  const map = new window.RakazoMap!.Map({
    container: box,
    style,
    maxZoom: 20,
    attributionControl: false,
    // The wheel scrolls the page.
    scrollZoom: false,
    dragRotate: false,
    touchPitch: false,
    // Paper shows only what the canvas still holds.
    canvasContextAttributes: { preserveDrawingBuffer: true },
    locale: {
      "Map.Title": words.t("map"),
      "NavigationControl.ZoomIn": words.t("zoomIn"),
      "NavigationControl.ZoomOut": words.t("zoomOut"),
    },
  });
  map.touchZoomRotate.disableRotation();
  map.keyboard.disableRotation();
  map.addControl(
    new window.RakazoMap!.NavigationControl({ showCompass: false }),
    words.dir === "rtl" ? "top-left" : "top-right",
  );
  return map;
}

/**
 * Puts the places and routes on the map and returns how to take them off. Shows them all, or what
 * the reader last saw of them.
 */
function drawPlaces(
  map: StreetMap,
  { places, lines, center, zoom }: Shown,
  rtl: boolean,
  seen?: View,
) {
  const { Marker, Popup } = window.RakazoMap!;
  const popup = new Popup({ offset: 16, closeButton: false, maxWidth: "240px" });
  let opened: HTMLElement | undefined;
  popup.on("close", () => {
    opened?.setAttribute("aria-expanded", "false");
    opened = undefined;
  });
  const points = [...places.flatMap(({ point }) => (point ? [point] : [])), ...lines.flat()];
  const pins = places.flatMap((place) => {
    if (!place.point) return [];
    const at = lngLat(place.point);
    const pin = document.createElement("button");
    pin.type = "button";
    pin.className = "rk-map-pin";
    pin.textContent = String(place.number);
    pin.style.cssText = `background:var(--rk-c${place.tone});color:var(--rk-on-c${place.tone})`;
    pin.setAttribute("aria-expanded", "false");
    pin.setAttribute(
      "aria-label",
      [place.number, place.name, place.category, place.detail].filter(Boolean).join(", "),
    );
    if (place.label) {
      const label = document.createElement("span");
      label.className = "rk-map-label";
      label.dir = "auto";
      label.textContent = place.label;
      pin.append(label);
    }
    pin.addEventListener("click", (event) => {
      // To the map this is a press beside the popup, which closes it.
      event.stopPropagation();
      const wasOpen = opened === pin;
      popup.remove();
      if (wasOpen) return;
      const content = document.createElement("div");
      for (const [tag, text] of [
        ["b", place.name],
        ["span", place.category],
      ] as const) {
        if (!text) continue;
        const line = content.appendChild(document.createElement(tag));
        line.dir = "auto";
        line.textContent = String(text);
      }
      popup.setLngLat(at).setDOMContent(content).addTo(map);
      opened = pin;
      pin.setAttribute("aria-expanded", "true");
    });
    pin.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || opened !== pin) return;
      event.preventDefault();
      popup.remove();
    });
    return [new Marker({ element: pin }).setLngLat(at).addTo(map)];
  });

  map.addSource("rakazo-routes", {
    type: "geojson",
    data: { type: "MultiLineString", coordinates: lines.flatMap(stretches) },
  });
  map.addLayer({
    id: "rakazo-routes",
    type: "line",
    source: "rakazo-routes",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-width": 3,
      "line-color": getComputedStyle(map.getContainer()).getPropertyValue("--rk-c1").trim(),
    },
  });

  const undraw = () => {
    popup.remove();
    for (const pin of pins) pin.remove();
    // Nothing to take off a map that was itself removed.
    if (!map.getLayer("rakazo-routes")) return;
    map.removeLayer("rakazo-routes");
    map.removeSource("rakazo-routes");
  };
  if (seen) {
    map.jumpTo(seen);
    return undraw;
  }
  // A given center stays in the middle: every point also counts on its far side.
  const framed = center
    ? [
        center,
        ...points.flatMap(([lat, lng]): LatLng[] => [
          [lat, lng],
          [clamp(2 * center[0] - lat, -85, 85), 2 * center[1] - lng],
        ]),
      ]
    : points;
  // The zoom buttons cover no pin.
  const [left, right] = rtl ? [88, 48] : [48, 88];
  const padding = { top: 48, bottom: 48, left, right };
  map.fitBounds(around(framed), { padding, maxZoom: 16, animate: false });
  map.jumpTo({
    ...(center && { center: lngLat(center) }),
    ...(Number.isFinite(zoom) && { zoom: clamp(zoom!, 0, 20) }),
  });

  return undraw;
}

/** Places on a street map, with every place listed below it. Without a map the list is all. */
export function PlaceMap({ center, zoom, height = 360, markers, legend = true, routes }: MapProps) {
  const words = useWords();
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const seen = useRef<View & { drawn: string }>(undefined);
  const [style, setStyle] = useState<StyleSpecification>();
  const [map, setMap] = useState<StreetMap>();
  const [near, setNear] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const [dropped, setDropped] = useState(false);
  const [failed, setFailed] = useState(false);

  const markerItems = objectItems(markers);
  const categories = [...new Set(markerItems.flatMap((place) => place.category || []))];
  const places = markerItems.map((place, index): Place => {
    const point = [place.lat, place.lng];
    return {
      ...place,
      point: isPoint(point) ? point : undefined,
      number: Number.isFinite(place.number) ? place.number! : index + 1,
      name: String(place.label || (isPoint(point) ? point.join(", ") : "")),
      // The legend's colours, in its order.
      tone: (Math.max(0, categories.indexOf(place.category ?? "")) % 5) + 1,
    };
  });
  const shown: Shown = {
    places,
    lines: objectItems(routes).map((route) =>
      (Array.isArray(route.points) ? route.points : []).filter(isPoint),
    ),
    center: isPoint(center) ? center : undefined,
    zoom,
  };
  const wanted =
    !!shown.center || places.some((place) => place.point) || shown.lines.flat().length > 0;
  const drawn = JSON.stringify(shown);

  useEffect(() => {
    if (!wanted) return;
    let closed = false;
    const tell = () => setIncomplete(true);
    window.addEventListener(INCOMPLETE, tell);
    const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    Promise.all([readText(theme), loadLibrary()]).then(
      ([text]) => {
        if (!closed) setStyle(inLanguage(JSON.parse(text), words.intl));
      },
      () => setFailed(true),
    );
    return () => {
      closed = true;
      window.removeEventListener(INCOMPLETE, tell);
    };
  }, [wanted, words]);

  useEffect(() => (style && root.current ? watchMap(root.current, setNear) : undefined), [style]);

  useEffect(() => {
    if (!style || !near || !box.current) return;
    let created: StreetMap;
    try {
      created = createMap(box.current, style, words);
    } catch {
      // No WebGL here: the list is all there is.
      setStyle(undefined);
      setIncomplete(true);
      return;
    }
    letPageScroll(box.current);
    created.once("style.load", () => setMap(created));
    // The browser may drop a drawing, for one more than it keeps or while the app is away.
    let open = true;
    created.on("webglcontextlost", () => setDropped(open));
    created.on("webglcontextrestored", () => setDropped(false));
    // A tile that arrived but cannot be read.
    created.on("error", (event) => {
      if ("tile" in event) setIncomplete(true);
    });
    // Paper is wider than the screen's column, and the map keeps the size it was drawn at.
    const { style: size } = box.current;
    const measure = () => size.setProperty("--drawn", `${created.getCanvas().clientWidth}px`);
    created.on("resize", measure);
    measure();
    return () => {
      open = false;
      setDropped(false);
      setMap(undefined);
      created.remove();
    };
  }, [style, words, near]);

  useEffect(() => {
    if (!map) return;
    const last = seen.current?.drawn === drawn ? seen.current : undefined;
    const undraw = drawPlaces(map, JSON.parse(drawn), words.dir === "rtl", last);
    return () => {
      const { lng, lat } = map.getCenter();
      seen.current = { drawn, center: [lng, lat], zoom: map.getZoom() };
      undraw();
    };
  }, [map, drawn, words]);

  if (!wanted && places.length === 0) return null;
  const note =
    wanted && (incomplete || dropped)
      ? words.t("mapIncomplete")
      : failed && places.length === 0
        ? words.t("noMap")
        : undefined;
  return (
    <div ref={root} className="rk-map">
      {style ? (
        <figure hidden={dropped}>
          <div
            ref={box}
            className="rk-map-card"
            data-none={words.t("noMap")}
            style={{ height: clamp(Number(height) || 360, 160, 640) }}
          />
          <figcaption>{creditOf(style)}</figcaption>
        </figure>
      ) : null}
      {note ? (
        <p className="rk-map-note" role="status">
          {note}
        </p>
      ) : null}
      {style && legend !== false ? <Legend names={categories} dots /> : null}
      <Rows
        rows={places.map((place) => ({
          lead: place.number,
          title: place.name || words.t("noPosition"),
          status: place.point || !place.name ? undefined : { label: words.t("noPosition") },
          detail: place.detail,
          meta: place.category,
        }))}
      />
    </div>
  );
}

export const MAP_CSS = `
.rk-map{display:flex;flex-direction:column;gap:.5rem;min-width:0}
.rk-map figure{margin:0;break-inside:avoid}
.rk-map .rk-legend-dot{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.rk-map figcaption{margin-top:.25rem;text-align:end;font-size:.75rem;line-height:1rem;color:var(--rk-tertiary)}
.rk-map-note{margin:0;font-size:.8125rem;line-height:1.25rem;color:var(--rk-secondary)}
.rk-map .rk-map-card{border-radius:12px;background:var(--rk-fill);direction:ltr;isolation:isolate;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.rk-map .rk-map-card .maplibregl-canvas-container.maplibregl-interactive,.rk-map .rk-map-card .maplibregl-canvas-container.maplibregl-interactive .maplibregl-canvas{touch-action:pan-y}
.rk-map-pin{display:flex;align-items:center;justify-content:center;min-width:28px;height:28px;padding:0 4px;border:2px solid var(--card);border-radius:999px;font:600 .8125rem/1 var(--rk-font);box-shadow:var(--rk-card-shadow);cursor:pointer}
.rk-map-pin:hover,.rk-map-pin:focus-visible{z-index:1}
.rk-map-pin[aria-expanded=true]{border-color:var(--foreground)}
.rk-map-pin[aria-expanded=true] .rk-map-label{display:none}
.rk-map-label,.rk-map .maplibregl-popup-content{width:max-content;border-radius:8px;background:var(--card);color:var(--foreground);box-shadow:var(--rk-card-shadow);overflow-wrap:anywhere}
.rk-map-label{position:absolute;top:28px;left:50%;translate:-50%;max-width:14rem;padding:2px 8px;font:500 .75rem/1rem var(--rk-font);pointer-events:none}
.rk-map .maplibregl-popup{z-index:2}
.rk-map .maplibregl-popup-content{max-width:100%;padding:8px 12px;font:.8125rem/1rem var(--rk-font);text-align:start}
.rk-map .maplibregl-popup-content :is(b,span){display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
.rk-map .maplibregl-popup-content span{color:var(--rk-secondary)}
.rk-map .maplibregl-popup-tip{border-top-color:var(--card);border-bottom-color:var(--card)}
.rk-map .maplibregl-popup-anchor-left .maplibregl-popup-tip{border-color:transparent;border-right-color:var(--card)}
.rk-map .maplibregl-popup-anchor-right .maplibregl-popup-tip{border-color:transparent;border-left-color:var(--card)}
.rk-map .maplibregl-ctrl-group{background:var(--card);box-shadow:var(--rk-card-shadow);border-radius:10px;overflow:hidden}
.rk-map .maplibregl-ctrl-group button{width:32px;height:32px}
.rk-map .maplibregl-ctrl-group button+button{border-top-color:var(--rk-hairline)}
[data-theme=dark] .rk-map .maplibregl-ctrl-icon{filter:invert(1)}
.rk-map :is(button,canvas):focus-visible{outline:2px solid var(--rk-accent);outline-offset:-2px}
@media print{.rk-map-card:empty::after{content:attr(data-none);display:grid;place-items:center;height:100%;color:var(--rk-secondary)}.rk-map .rk-map-card{width:var(--drawn)}.rk-map figcaption{text-align:start}.rk-map .maplibregl-control-container{display:none}}
`;
