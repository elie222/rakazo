import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const name = "rakazo-computers";

const computer = defineContainer({
  name,
  schedulingPolicy: "durable-object",
  images: { computer: { dockerfile: "./Dockerfile" } },
});

export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-12-07",
    env: {
      COMPUTERS: bindings.durableObject({ worker: name, exportName: "Computer" }),
      // The bearer token Rakazo sends, the same value as its CLOUDFLARE_SANDBOX_TOKEN.
      RAKAZO_TOKEN: bindings.secret(),
    },
    exports: {
      Computer: exports.durableObject({ storage: "sqlite", container: computer }),
    },
  },
  containers: [computer],
});
