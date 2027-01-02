import { darkTokens } from "@rakazo/ui-tokens";
import mermaid from "mermaid";
import { expect, it } from "vitest";
import { chatMermaidConfig, mermaidSvgImage } from "./mermaid";

it("sizes flowchart boxes to their labels so a short flow fits a chat message", async () => {
  mermaid.initialize(chatMermaidConfig(darkTokens, "dark"));
  const { svg } = await mermaid.render(
    "size-check",
    "graph LR\n  A[Clone repo] --> B[Branch] --> C[Tests] --> D[Pull request]",
  );
  expect(mermaidSvgImage(svg)!.width).toBeLessThan(700);
});
