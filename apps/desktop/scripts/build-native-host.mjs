import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";

const desktop = path.resolve(import.meta.dirname, "..");
const out = path.join(desktop, "build/native-host");
// Use the same release descriptor as the Electron bundle. A development
// archive without a pinned download cannot be installed by the companion.
const descriptor = path.join(desktop, "build/server-bundle.json");
const bundle = JSON.parse(await readFile(descriptor, "utf8"));
const { version } = JSON.parse(await readFile(path.join(desktop, "package.json"), "utf8"));
if (
  bundle.version !== version ||
  !bundle.url?.startsWith("https://") ||
  !/^[a-f0-9]{64}$/.test(bundle.sha256) ||
  !Number.isSafeInteger(bundle.size) ||
  bundle.size <= 0
) {
  throw new Error("Expected the matching signed release’s server bundle descriptor.");
}
await mkdir(path.join(out, "stack"), { recursive: true });
await build({
  entryPoints: [path.join(desktop, "src/main/this-computer/companion/main.ts")],
  outfile: path.join(out, "host.cjs"),
  platform: "node",
  target: "node24",
  format: "cjs",
  bundle: true,
  conditions: ["development"],
});
await copyFile(
  path.resolve(desktop, "../../infra/compose/.env.images.example"),
  path.join(out, "stack/.env.images.example"),
);
await copyFile(descriptor, path.join(out, "server-bundle.json"));
