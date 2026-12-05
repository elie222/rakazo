/** The letter that stands in for a picture: a name's first character, or "?" for no name. */
export function initial(name: string): string {
  return Array.from(name.trim())[0]?.toUpperCase() ?? "?";
}
