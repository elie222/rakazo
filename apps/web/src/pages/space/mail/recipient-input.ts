/** Takes the address out of a pasted `Name <address>`; the server accepts bare addresses only. */
export function parseRecipientInput(raw: string): string[] {
  return raw
    .replace(/"(?:[^"\\]|\\.)*"/g, "")
    .split(/[,;]/)
    .flatMap((entry) => {
      const named = [...entry.matchAll(/<([^<>]*)>/g)].map((match) => match[1]!);
      return named.length > 0 ? named : entry.split(/\s+/);
    })
    .map((entry) => entry.trim())
    .filter(Boolean);
}
