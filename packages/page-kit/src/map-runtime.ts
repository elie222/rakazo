import {
  addProtocol,
  Marker,
  NavigationControl,
  Popup,
  Map as StreetMap,
  setWorkerUrl,
} from "maplibre-gl";

// Set by the build: a page can load neither file by address.
declare const __MAP_WORKER__: string;
declare const __MAP_CSS__: string;

const maplibre = { addProtocol, Map: StreetMap, Marker, NavigationControl, Popup };

declare global {
  interface Window {
    RakazoMap?: typeof maplibre;
  }
}

const style = document.createElement("style");
style.textContent = __MAP_CSS__;
document.head.append(style);

const worker = URL.createObjectURL(new Blob([__MAP_WORKER__], { type: "text/javascript" }));
// The ending asks MapLibre for a classic worker. A module worker does not start from a blob in a
// frame without an origin, and the page's policy refuses the `data:` address used instead.
setWorkerUrl(`${worker}#.cjs`);

window.RakazoMap = maplibre;
