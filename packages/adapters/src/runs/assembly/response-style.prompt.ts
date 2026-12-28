import type { ResponseStyle } from "@rakazo/contracts";

export function responseStyle(bot?: string | null, space?: string | null): ResponseStyle {
  const style = bot ?? space;
  return style === "concise" || style === "detailed" ? style : "normal";
}

export function responseStyleInstruction(style: ResponseStyle): string {
  switch (style) {
    case "concise":
      return "Answer simple questions in one to three sentences. Aim for under 120 words. Skip headings, tables and follow-up offers unless needed. Give full steps, code or more detail when requested.";
    case "detailed":
      return "Explain the answer with relevant steps, examples and trade-offs. Honor requests for a shorter answer.";
    case "normal":
      return "";
  }
}
