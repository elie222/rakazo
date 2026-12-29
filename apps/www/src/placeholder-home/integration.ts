import type { AstroIntegration } from "astro";

/**
 * The home page lives in the private marketing repository. Without it, `/` is this placeholder so
 * the docs and changelog still build and link home.
 */
export const placeholderHome: AstroIntegration = {
  name: "placeholder-home",
  hooks: {
    "astro:config:setup": ({ injectRoute }) => {
      injectRoute({ pattern: "/", entrypoint: new URL("./index.astro", import.meta.url) });
      injectRoute({ pattern: "/index.md", entrypoint: new URL("./index.md.ts", import.meta.url) });
    },
  },
};
