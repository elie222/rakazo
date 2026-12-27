/** Characters to compare. Past this the search would hold up the server. */
const MAX_COMPARED = 1_000_000_000;

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&#39;": "'" };

/** One spelling for a name, however text, a link, Markdown or HTML writes it. */
function plain(text: string) {
  return (
    text
      .replace(/(?:%[0-9a-f]{2})+/gi, (code) =>
        Buffer.from(code.replaceAll("%", ""), "hex").toString(),
      )
      .replace(/&(?:amp|quot|#39);/g, (entity) => ENTITIES[entity]!)
      .replaceAll("\\", "")
      .replace(/[\s+]+/g, " ")
      // Unicode's limit for safe text. Sorting a longer run of accents would hold up the server.
      .replace(/(\p{M}{30})\p{M}+/gu, "$1")
      .normalize()
      .toLowerCase()
  );
}

/**
 * The listed files a report names, by path, whole or without its leading folders. A name that fits
 * several files comes back once, as ambiguous. A name inside a longer unlisted one counts, because
 * a file too many is better than one lost. Undefined when there is too much text to search.
 */
export function namedFiles<File extends { path: string }>(report: string, files: File[]) {
  let rest = plain(report);
  const listed = files.map((file) => ({ file, path: plain(file.path) }));
  let compared = 0;
  for (const { path } of listed)
    compared += 2 * path.split("/").length * (path.length + rest.length);
  if (compared > MAX_COMPARED) return undefined;
  const named = new Map<File, File & { ambiguous?: boolean }>();
  for (const whole of [true, false]) {
    const names = new Map<string, typeof listed>();
    for (const entry of listed) {
      const { path } = entry;
      const folder = path.lastIndexOf("/") + 1;
      const dot = path.lastIndexOf(".");
      const extended = dot > folder;
      const end = whole || !extended ? path.length : dot;
      for (let from = 0; ; from = path.indexOf("/", from) + 1) {
        const text = path.slice(from, end);
        // Without its extension or a folder a name can be an ordinary word, unless marked as code.
        const name = from < folder || (whole && extended) ? text : `\`${text}\``;
        const same = names.get(name);
        if (same) same.push(entry);
        else names.set(name, [entry]);
        if (from === folder) break;
      }
    }
    // The longest first, each place read once, so "a.png" is not found again inside "my a.png".
    for (const [name, endings] of [...names].sort(([a], [b]) => b.length - a.length)) {
      if (!rest.includes(name)) continue;
      rest = rest.replaceAll(name, "\n");
      const exact = endings.filter(({ path }) => path === name);
      const matches = exact.length ? exact : endings;
      if (matches.some(({ file }) => named.has(file))) continue;
      // Names that differ only in how they are written are different files, so each counts.
      const depth = name.split("/").length;
      const spelled = new Map<string, File>();
      for (const { file } of matches) {
        const spelling = file.path.split("/").slice(-depth).join("/");
        const twin = spelled.get(spelling);
        if (twin) named.set(twin, { ...twin, ambiguous: true });
        else {
          spelled.set(spelling, file);
          named.set(file, file);
        }
      }
    }
  }
  // In the order the provider lists them.
  return files.flatMap((file) => named.get(file) ?? []);
}
