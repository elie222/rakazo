function terminalFilter() {
  let state: "text" | "escape" | "intermediate" | "csi" | "osc" | "string" = "text";
  let stringEscape = false;

  return (text: string): string => {
    let output = "";
    for (const char of text) {
      const code = char.charCodeAt(0);
      if (state === "osc" || state === "string") {
        // Control strings can carry printable commands or links across chat chunks.
        if (
          code === 0x9c ||
          code === 0x18 ||
          code === 0x1a ||
          (state === "osc" && code === 0x07) ||
          (stringEscape && char === "\\")
        ) {
          state = "text";
        }
        stringEscape = code === 0x1b;
      } else if (code === 0x1b) {
        state = "escape";
      } else if (code === 0x9b || (state === "escape" && char === "[")) {
        state = "csi";
      } else if (code === 0x9d || (state === "escape" && char === "]")) {
        state = "osc";
        stringEscape = false;
      } else if (
        code === 0x90 ||
        code === 0x98 ||
        code === 0x9e ||
        code === 0x9f ||
        (state === "escape" && "PX^_".includes(char))
      ) {
        state = "string";
        stringEscape = false;
      } else if (code === 0x18 || code === 0x1a) {
        state = "text";
      } else if (state === "csi") {
        if (code >= 0x40 && code <= 0x7e) state = "text";
        else if (code < 0x20 || code >= 0x7f) {
          state = "text";
          if (char === "\t" || char === "\n" || code > 0x9f) output += char;
        }
      } else if (state === "escape" || state === "intermediate") {
        if (code >= 0x20 && code <= 0x2f) state = "intermediate";
        else if (code >= 0x30 && code <= 0x7e) state = "text";
        else {
          state = "text";
          if (char === "\t" || char === "\n" || code > 0x9f) output += char;
        }
      } else if (char === "\t" || char === "\n" || (code >= 0x20 && (code < 0x7f || code > 0x9f))) {
        output += char;
      }
    }
    return output;
  };
}

export function terminalText(text: string): string {
  return terminalFilter()(text);
}

export async function printChat(
  chunks: AsyncIterable<string>,
  json: boolean,
  write: (text: string) => void,
): Promise<void> {
  let reply = "";
  const filter = terminalFilter();
  for await (const text of chunks) {
    if (json) reply += text;
    else write(filter(text));
  }
  write(json ? `${JSON.stringify({ reply })}\n` : "\n");
}
