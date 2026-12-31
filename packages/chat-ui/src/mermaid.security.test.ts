// @vitest-environment ctrl-dom

import { darkTokens } from "@rakazo/ui-tokens";
import mermaid from "mermaid";
import { expect, it } from "vitest";
import { chatMermaidConfig } from "./mermaid";

it("keeps the real Mermaid config strict despite hostile init directives", async () => {
  mermaid.initialize(chatMermaidConfig(darkTokens, "dark"));
  const { config } =
    await mermaid.prepare(`%%{init: {"securityLevel":"loose","imageLabels":true,"secure":[]}}%%
graph LR
  A --> B`);
  expect(config.securityLevel).toBe("strict");
  expect(config.imageLabels).toBe(false);
  expect(config.secure).toContain("imageLabels");
});

it("keeps CSS from a diagram's init directive out of the page", async () => {
  mermaid.initialize(chatMermaidConfig(darkTokens, "dark"));
  const css = "background:url(https://example.test/a.png)";
  const { config } =
    await mermaid.prepare(`%%{init: {"themeCSS":"${css}","fontFamily":"${css}","altFontFamily":"${css}"}}%%
graph LR
  A --> B`);
  expect(JSON.stringify(config)).not.toContain("example.test");
});
