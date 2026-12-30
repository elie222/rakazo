#!/usr/bin/env node
// Lists, fills and checks untranslated entries in the shared Lingui catalogs.
//
//   node catalog-gaps.ts list <locale>          JSON array of untranslated entries, with their
//                                               English text
//   node catalog-gaps.ts apply <locale> <file>  fill empty entries from a {key: translation}
//                                               JSON file, or from another messages.po
//   node catalog-gaps.ts check [locale...]      count gaps and placeholder mismatches
//
// A key is the msgid, or `msgctxt\u0004msgid` when the entry has a context, prefixed with
// `explicit-id:` for messages declared with an explicit id. `apply` only
// writes entries that are still empty, so it never overwrites a translation, and
// skips a translation whose placeholders do not match its English source.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const LOCALES_DIR = "packages/i18n/locales";
const SOURCE_LOCALE = "en";

export type Gap = {
  key: string;
  msgctxt: string | null;
  msgid: string;
  english: string;
  notes: string[];
};

type Entry = Omit<Gap, "english"> & {
  explicitId: boolean;
  msgstr: string;
  msgstrAt: [number, number];
};

// A field is its keyword line plus any quoted continuation lines, joined.
function readField(block: string, keyword: string) {
  const match = new RegExp(`^${keyword} ".*"$(?:\\n^".*"$)*`, "m").exec(block);
  if (!match) return null;
  const value = match[0]
    .slice(keyword.length + 1)
    .split("\n")
    .map((line) => JSON.parse(line) as string)
    .join("");
  return { value, at: [match.index, match.index + match[0].length] as [number, number] };
}

function parseEntry(block: string): Entry | null {
  const context = readField(block, "msgctxt");
  const id = readField(block, "msgid");
  const str = readField(block, "msgstr");
  if (!id || !str || id.value === "") return null;
  const msgctxt = context?.value ?? null;
  const notes = block.split("\n").filter((line) => line.startsWith("#.") || line.startsWith("#:"));
  const explicitId = notes.includes("#. js-lingui-explicit-id");
  return {
    // An explicit-id message can share its text with a source-text one, so its key differs.
    key: `${explicitId ? "explicit-id:" : ""}${msgctxt ? `${msgctxt}\u0004` : ""}${id.value}`,
    msgctxt,
    msgid: id.value,
    notes,
    explicitId,
    msgstr: str.value,
    msgstrAt: str.at,
  };
}

// An explicit-id entry's msgid is an id; its English text is in `sourceTranslations`.
export function listGaps(
  po: string,
  sourceTranslations: Readonly<Record<string, string>> = {},
): Gap[] {
  return po
    .split("\n\n")
    .map(parseEntry)
    .filter((entry): entry is Entry => entry !== null && entry.msgstr === "")
    .map((entry) => ({
      key: entry.key,
      msgctxt: entry.msgctxt,
      msgid: entry.msgid,
      english: sourceOf(entry, sourceTranslations) ?? entry.msgid,
      notes: entry.notes,
    }));
}

// Every non-empty translation in a catalog, keyed like `listGaps`.
export function translationsOf(po: string): Record<string, string> {
  return Object.fromEntries(
    po
      .split("\n\n")
      .map(parseEntry)
      .filter((entry): entry is Entry => entry !== null && entry.msgstr !== "")
      .map((entry) => [entry.key, entry.msgstr]),
  );
}

// Lingui's formatter breaks a value after each newline onto continuation lines.
const poString = (value: string) =>
  value
    .split(/(?<=\n)(?!$)/)
    .map((line) => JSON.stringify(line))
    .join("\n");

// With `sourceTranslations` (the English catalog's), a translation that breaks a placeholder,
// tag or plural `#` is skipped and counted as rejected instead of written.
export function applyTranslations(
  po: string,
  translations: Record<string, unknown>,
  sourceTranslations?: Readonly<Record<string, string>>,
) {
  let filled = 0;
  let rejected = 0;
  const blocks = po.split("\n\n").map((block) => {
    const entry = parseEntry(block);
    if (entry?.msgstr !== "") return block;
    const value = translations[entry.key];
    if (typeof value !== "string" || !value.trim()) return block;
    if (sourceTranslations && !matchesSource(sourceOf(entry, sourceTranslations), value)) {
      rejected++;
      return block;
    }
    filled++;
    const [start, end] = entry.msgstrAt;
    return `${block.slice(0, start)}msgstr ${poString(value)}${block.slice(end)}`;
  });
  return { po: blocks.join("\n\n"), filled, rejected };
}

// A plural shows its number through `#`; a translation may add one but must not drop it.
const showsCount = (text: string) =>
  /\{\w+,\s*(?:plural|selectordinal)\b/.test(text) && text.includes("#");

function tokens(text: string) {
  const names = new Set([
    ...[...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]),
    ...[...text.matchAll(/\{(\w+),\s*(?:plural|select|selectordinal)\b/g)].map((m) => m[1]),
  ]);
  const tags = [...text.matchAll(/<\/?\d+\/?>/g)].map((m) => m[0]);
  return JSON.stringify([[...names].sort(), tags.sort()]);
}

const sourceOf = (entry: Entry, sourceTranslations: Readonly<Record<string, string>>) =>
  entry.explicitId ? sourceTranslations[entry.key] : entry.msgid;

const matchesSource = (source: string | undefined, msgstr: string) =>
  source !== undefined &&
  tokens(source) === tokens(msgstr) &&
  !(showsCount(source) && !showsCount(msgstr)) &&
  msgstr.split("{").length === msgstr.split("}").length;

export function findMismatches(po: string, sourceTranslations: Readonly<Record<string, string>>) {
  const mismatches: string[] = [];
  for (const block of po.split("\n\n")) {
    const entry = parseEntry(block);
    if (!entry?.msgstr) continue;
    const source = sourceOf(entry, sourceTranslations);
    if (source === undefined) {
      mismatches.push(`${JSON.stringify(entry.key)} has no source text in the English catalog`);
    } else if (!matchesSource(source, entry.msgstr)) {
      mismatches.push(`${JSON.stringify(entry.key)} -> ${JSON.stringify(entry.msgstr)}`);
    }
  }
  return mismatches;
}

const catalogPath = (locale: string) => join(LOCALES_DIR, locale, "messages.po");
export function catalogLocales(directory: string) {
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function main([command, ...args]: string[]) {
  if (command === "list" && args.length === 1) {
    const sourceTranslations = translationsOf(readFileSync(catalogPath(SOURCE_LOCALE), "utf8"));
    const gaps = listGaps(readFileSync(catalogPath(args[0]), "utf8"), sourceTranslations);
    console.log(JSON.stringify(gaps, null, 1));
    return 0;
  }
  if (command === "apply" && args.length === 2) {
    const path = catalogPath(args[0]);
    const source = readFileSync(args[1], "utf8");
    const translations: Record<string, unknown> = args[1].endsWith(".po")
      ? translationsOf(source)
      : JSON.parse(source);
    const sourceTranslations = translationsOf(readFileSync(catalogPath(SOURCE_LOCALE), "utf8"));
    const result = applyTranslations(readFileSync(path, "utf8"), translations, sourceTranslations);
    writeFileSync(path, result.po);
    console.log(`${args[0]}: filled ${result.filled}, rejected ${result.rejected}`);
    return 0;
  }
  if (command === "check") {
    const sourceTranslations = translationsOf(readFileSync(catalogPath(SOURCE_LOCALE), "utf8"));
    let failed = false;
    const locales = args.length
      ? args
      : catalogLocales(LOCALES_DIR).filter((locale) => locale !== SOURCE_LOCALE);
    for (const locale of locales) {
      const po = readFileSync(catalogPath(locale), "utf8");
      const gaps = listGaps(po).length;
      const mismatches = findMismatches(po, sourceTranslations);
      console.log(`${locale}: ${gaps} untranslated, ${mismatches.length} placeholder mismatches`);
      for (const line of mismatches) console.log(`  ${line}`);
      failed ||= gaps > 0 || mismatches.length > 0;
    }
    return failed ? 1 : 0;
  }
  console.error("usage: catalog-gaps.ts list <locale> | apply <locale> <file> | check [locale...]");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
