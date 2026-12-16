import { readFileSync } from "node:fs";

// Replaced by the server bundler; development reads the same manifest.
declare const __RAKAZO_SERVER_VERSION__: string;

/** The release this server was built from. Server images and desktop builds share one release tag. */
export const serverVersion: string =
  typeof __RAKAZO_SERVER_VERSION__ === "string"
    ? __RAKAZO_SERVER_VERSION__
    : JSON.parse(readFileSync(new URL("../../../desktop/package.json", import.meta.url), "utf8"))
        .version;
