import type { ResolvedAppearance } from "@rakazo/ui-tokens";
import { webTokensForAppearance } from "@rakazo/ui-tokens";
import mermaid from "mermaid";
import { chatMermaidConfig, mermaidSvgImage } from "./mermaid";

// Load the renderer, theme and SVG conversion together only for diagram fences.
export async function drawDiagram(
  id: string,
  source: string,
  appearance: ResolvedAppearance,
  parseOnly: boolean,
  cancelled: () => boolean,
) {
  mermaid.initialize(chatMermaidConfig(webTokensForAppearance(appearance), appearance));
  try {
    if (!(await mermaid.parse(source, { suppressErrors: true }))) return null;
    if (parseOnly || cancelled()) return undefined;
    return mermaidSvgImage((await mermaid.render(id, source)).svg) ?? null;
  } catch {
    return null;
  }
}
