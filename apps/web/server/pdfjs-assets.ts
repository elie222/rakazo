import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { Plugin } from "vite";
import { PDFJS_ASSET_FOLDERS, pdfjsAssetsPath } from "../src/components/messages/pdfjs-assets.js";
import { CONTENT_TYPES } from "./missing-asset.js";

const pdfjsRoot = path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));

/** The pdf.js files the viewer fetches, by their path under the folder they are served from. */
export function pdfjsAssetFiles(root = pdfjsRoot): { prefix: string; files: string[] } {
  const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
    version: string;
  };
  return {
    prefix: pdfjsAssetsPath(version),
    files: PDFJS_ASSET_FOLDERS.flatMap((folder) =>
      readdirSync(path.join(root, folder)).map((name) => `${folder}/${name}`),
    ),
  };
}

/** Emits pdf.js's files into the build, and serves them from the package in development. */
export function pdfjsAssets(root = pdfjsRoot): Plugin {
  const { prefix, files } = pdfjsAssetFiles(root);
  const served = new Set(files);
  return {
    name: "rakazo-pdfjs-assets",
    generateBundle() {
      for (const file of files) {
        this.emitFile({
          type: "asset",
          fileName: `${prefix}${file}`,
          source: readFileSync(path.join(root, file)),
        });
      }
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split("?", 1)[0] ?? "";
        const file = pathname.startsWith(`/${prefix}`) ? pathname.slice(prefix.length + 1) : "";
        if (!served.has(file)) return next();
        res.setHeader(
          "content-type",
          CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
        );
        res.end(readFileSync(path.join(root, file)));
      });
    },
  };
}
