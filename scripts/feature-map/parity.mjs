// Where each client stands against the feature map: `node scripts/feature-map/parity.mjs` prints
// Exact's gaps, missing first. `--json` prints the map with the drift `pnpm checks` fails on.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { areas } from "./feature-map.mjs";

const repo = new URL("../../", import.meta.url);
const read = (file) => readFileSync(new URL(file, repo), "utf8");
const statuses = ["missing", "partial", "done", "n/a"];

function listIn(file, block, item) {
  const found = [...(block.exec(read(file))?.[1] ?? "").matchAll(item)].map((match) => match[1]);
  if (!found.length) throw new Error(`Cannot read the ids in ${file}`);
  return found;
}

function webRoutes() {
  const app = read("apps/web/src/App.tsx");
  const single = [...app.matchAll(/<Route\s+(?:key=\{\w+\}\s+)?path=(?:"([^"]+)"|\{([A-Z_]+)\})/g)]
    .map((match) => match[1] ?? match[2])
    .filter((path) => path !== undefined);
  const mapped = [...app.matchAll(/\{\[((?:\s*"[^"]+",?)+)\s*\]\.map\(\(path\)/g)].flatMap(
    (match) => [...match[1].matchAll(/"([^"]+)"/g)].map((entry) => entry[1]),
  );
  const admin = listIn("apps/web/src/pages/auth/admin-pages.ts", /([\s\S]*)/, /path: "([^"]+)"/g);
  return [...single, ...mapped, ...admin];
}

function mobileRoutes(folder = "") {
  return readdirSync(new URL(`apps/mobile/app/${folder}`, repo), { withFileTypes: true }).flatMap(
    (entry) => {
      if (entry.isDirectory()) return mobileRoutes(`${folder}${entry.name}/`);
      if (!entry.name.endsWith(".tsx") || entry.name.startsWith("_")) return [];
      return [`${folder}${entry.name.slice(0, -4)}`];
    },
  );
}

/** Every place a client offers that the map must name, as `surface` and the place's id. */
export function readInventory() {
  const overlay = "apps/web/src/pages/shell/shell-overlay-url.ts";
  const inventory = {
    web: [
      ...webRoutes(),
      ...listIn(overlay, /const SETTINGS_SECTIONS = \[([\s\S]*?)\]/, /"([\w-]+)"/g).map(
        (id) => `settings:${id}`,
      ),
      ...listIn(overlay, /export type ShellOverlay =([\s\S]*?)\n {2}\| null;/, /kind: "(\w+)"/g)
        .filter((kind) => kind !== "settings")
        .map((kind) => `overlay:${kind}`),
      ...listIn(
        "apps/web/src/pages/shell/right-panel-state.ts",
        /export type Panel =([\s\S]*?);/,
        /"([\w-]+)"/g,
      ).map((id) => `panel:${id}`),
    ],
    mobile: mobileRoutes(),
  };
  if (existsSync(new URL("apps/exact/app.contract", repo))) {
    inventory.exact = [
      ...listIn("apps/exact/app.contract", /^routes nav\n([\s\S]*?)\n\n/m, /^\s+(\w+)\s+"/gm).map(
        (id) => `route:${id}`,
      ),
      ...listIn(
        "apps/exact/src/settings/settings.contract",
        /fn panes\(\): Pane\[\] = \[(.*)\]/,
        /Pane\(id="([\w-]+)"/g,
      ).map((id) => `pane:${id}`),
    ];
  }
  return inventory;
}

const fileRoots = { web: "apps/web/src/", mobile: "apps/mobile/app/", exact: "apps/exact/" };

function placeExists(surface, place, ids) {
  if (ids.includes(place)) return true;
  const file = surface === "mobile" ? `${place}.tsx` : place;
  return /\.\w+$/.test(file) && existsSync(new URL(fileRoots[surface] + file, repo));
}

/** What the map gets wrong about the clients: places it misses, names that are gone, bad entries. */
export function findDrift(inventory, map = areas) {
  const problems = [];
  const named = { web: new Set(), mobile: new Set(), exact: new Set() };
  const ids = new Set();
  for (const feature of map.flatMap((area) => area.features)) {
    if (ids.has(feature.id)) problems.push(`Two features are named ${feature.id}`);
    ids.add(feature.id);
    if (!statuses.includes(feature.status))
      problems.push(`${feature.id}: status must be one of ${statuses.join(", ")}`);
    if ((feature.status === "partial" || feature.status === "n/a") && !feature.gap)
      problems.push(`${feature.id}: a ${feature.status} feature says why in gap`);
    if ((feature.status === "done" || feature.status === "partial") && !feature.exact.length)
      problems.push(`${feature.id}: a ${feature.status} feature names where Exact has it`);
    for (const surface of Object.keys(inventory)) {
      for (const place of feature[surface]) {
        named[surface].add(place);
        if (!placeExists(surface, place, inventory[surface]))
          problems.push(`${feature.id}: ${surface} has no ${place}`);
      }
    }
  }
  for (const [surface, places] of Object.entries(inventory)) {
    for (const place of places) {
      if (!named[surface].has(place)) problems.push(`Not in the feature map: ${surface} ${place}`);
    }
  }
  return problems;
}

function gapList(map) {
  const lines = [];
  for (const status of ["missing", "partial"]) {
    const rows = map.flatMap((area) =>
      area.features
        .filter((feature) => feature.status === status)
        .map((feature) => ({ area: area.area, feature })),
    );
    if (!rows.length) continue;
    lines.push(`${status === "missing" ? "Missing" : "Partial"} (${rows.length})`);
    let area = "";
    for (const row of rows) {
      if (row.area !== area) lines.push(`  ${row.area}`);
      area = row.area;
      lines.push(`    ${row.feature.name}${row.feature.gap ? `: ${row.feature.gap}` : ""}`);
    }
    lines.push("");
  }
  const count = (status) =>
    map.flatMap((area) => area.features).filter((feature) => feature.status === status).length;
  lines.push(`Done ${count("done")}, not applicable ${count("n/a")}`);
  const mobile = map
    .flatMap((area) => area.features)
    .filter((feature) => feature.mobileGap || !feature.mobile.length);
  if (mobile.length) {
    lines.push("", "Where mobile differs from web");
    for (const feature of mobile)
      lines.push(`  ${feature.name}: ${feature.mobileGap ?? "Not on mobile."}`);
  }
  return lines.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { values } = parseArgs({ options: { json: { type: "boolean" } } });
  const drift = findDrift(readInventory());
  if (values.json) console.log(JSON.stringify({ areas, drift }, null, 2));
  else console.log(gapList(areas));
  if (drift.length && !values.json) {
    const map = relative(process.cwd(), fileURLToPath(new URL("feature-map.mjs", import.meta.url)));
    console.log(`\nFeature map notes (${map}):\n${drift.join("\n")}`);
  }
}
