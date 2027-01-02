import { fileURLToPath } from "node:url";
import { build } from "esbuild";

await build({
  entryPoints: [
    fileURLToPath(
      new URL("../../../packages/adapters/src/calls/native-live-main.ts", import.meta.url),
    ),
  ],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: process.argv[2],
  define: {
    "process.env.WS_NO_BUFFER_UTIL": "true",
    "process.env.WS_NO_UTF_8_VALIDATE": "true",
  },
});
