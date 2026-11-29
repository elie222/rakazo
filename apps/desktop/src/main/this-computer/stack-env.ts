// Where Compose publishes the local stack's web server, read from the `.env` the stack was
// started with, the way Compose itself reads that file.
import path from "node:path";
import { loopbackIpAddress } from "@rakazo/core/node/desktop-stack-identity";
import { readPrivateFile } from "../setup/setup-store.js";

export const STACK_ENV_FILE = ".env";
const MAX_STACK_ENV_BYTES = 64 * 1024;

/**
 * The one loopback address Compose publishes the stack's web server on, from the `.env` the
 * stack was started with: `RAKAZO_WEB_BIND`, `127.0.0.1` where that is unset or empty, as in
 * the compose file. Compose gets none of the app's own environment beyond what Docker needs,
 * so the file is the only place the address comes from.
 *
 * Null when the file cannot be read, or does not say so plainly: for a wildcard or a name,
 * since another server can then hold a loopback address of the same port, and no alias of the
 * origin can be vouched for. The file is read the way Compose reads it, as a whole: a quoted
 * value runs on over the lines below, where Compose reads no assignment, and a line Compose
 * refuses refuses the file, as does a value Compose would refuse to interpolate. So the
 * address comes only from what the assignments in the file, taken in order and the last of
 * them winning, resolve to.
 */
export async function webBindAddress(dir: string): Promise<string | null> {
  const env = await readPrivateFile(path.join(dir, STACK_ENV_FILE), MAX_STACK_ENV_BYTES);
  return env === null ? null : webBindIn(env);
}

/** The address `webBindAddress` gives for the text of a `.env`. */
function webBindIn(env: string): string | null {
  let bind: string | undefined;
  // Compose drops one byte-order mark at the start of the file.
  const src = env.replace(/^\uFEFF/, "");
  let at = 0;
  for (;;) {
    at = statementStart(src, at);
    if (at === src.length) break;
    const named = statementKey(src, at);
    if (named === null) return null;
    if (named.bare) {
      // A name alone takes Compose's own value for it, from an environment the app cannot
      // see, and that value wins over anything the file set above.
      if (named.key === "RAKAZO_WEB_BIND") return null;
      at = named.rest;
      continue;
    }
    const value = statementValue(src, named.rest);
    if (value === null) return null;
    if (composeRefusesValue(value.raw, value.quote)) return null;
    if (named.key === "RAKAZO_WEB_BIND") bind = value.raw;
    at = value.rest;
  }
  if (bind === undefined || bind === "") return "127.0.0.1";
  // A `$` stands for an interpolation and a `\` for an escape, and neither resolves to a
  // plain address the file alone can name.
  if (bind.includes("$") || bind.includes("\\")) return null;
  return loopbackIpAddress(bind);
}

/** The whitespace Go's unicode.IsSpace counts, where no statement begins and a value ends. */
const GO_SPACE = /[\t\n\v\f\r \u0085\u00a0\p{Z}]/u;
/** The whitespace Go's isSpace counts in a key scan and at a value start: no line break. */
const GO_INLINE_SPACE = /[\t\v\f\r \u0085\u00a0]/u;
/** The letters and numbers a key may hold beyond `_`, `.`, `-`, `[` and `]`. */
const GO_KEY_CHAR = /\p{L}|\p{N}/u;
/** What a key and an unquoted value end at. */
const GO_TRAILING_SPACE = new RegExp(`${GO_SPACE.source}+$`, "u");
/** A leading `export` is dropped, as are the spaces after it. */
const EXPORT_PREFIX = /^export[\t\n\f\r ]/;

/** Where the next statement begins: past all whitespace, and past whole comment lines. */
function statementStart(src: string, at: number): number {
  for (;;) {
    while (at < src.length && GO_SPACE.test(src.charAt(at))) at++;
    if (at === src.length || src.charAt(at) !== "#") return at;
    // Everything to the line's end is the comment; another statement may follow it.
    const lineEnd = src.indexOf("\n", at);
    if (lineEnd === -1) return src.length;
    at = lineEnd + 1;
  }
}

/** One statement's name, where its value starts, and whether a name alone inherits one. */
function statementKey(
  src: string,
  at: number,
): { key: string; rest: number; bare: boolean } | null {
  if (EXPORT_PREFIX.test(src.slice(at, at + 7))) {
    at += "export".length;
    while (at < src.length && GO_INLINE_SPACE.test(src.charAt(at))) at++;
    // An `export` with no name at the end of the file is a line Compose refuses.
    if (at === src.length) return null;
  }
  const nameStart = at;
  let end = -1;
  let bare = false;
  for (; at < src.length; at++) {
    const char = src.charAt(at);
    if (GO_INLINE_SPACE.test(char)) continue;
    if (char === "=" || char === ":") {
      end = at;
      break;
    }
    if (char === "\n") {
      end = at;
      bare = true;
      break;
    }
    if (!"_.-[]".includes(char) && !GO_KEY_CHAR.test(char)) return null;
  }
  if (end === -1) {
    // The file ends right after the name, with no line break: it inherits a value.
    end = src.length;
    bare = true;
  }
  const key = src.slice(nameStart, end).replace(GO_TRAILING_SPACE, "");
  // A space inside the name is a line Compose refuses, and so is this file then.
  if (key.includes(" ")) return null;
  return { key, rest: end === src.length ? src.length : end + 1, bare };
}

/** The value after a name: quoted over the lines below, or bare to the end of its line. */
function statementValue(
  src: string,
  at: number,
): { raw: string; rest: number; quote: "'" | '"' | null } | null {
  while (at < src.length && GO_INLINE_SPACE.test(src.charAt(at))) at++;
  const quote = src.charAt(at);
  if (quote === '"' || quote === "'") {
    let raw = "";
    let escaped = false;
    for (let i = at + 1; i < src.length; i++) {
      const char = src[i];
      if (char !== quote) {
        if (!escaped && char === "\\") {
          escaped = true;
        } else {
          if (escaped) {
            escaped = false;
            raw += "\\";
          }
          raw += char;
        }
        continue;
      }
      if (escaped) {
        escaped = false;
        raw += char;
        continue;
      }
      return { raw, rest: i + 1, quote };
    }
    // Compose refuses a quote that never closes, over the whole file.
    return null;
  }
  const lineEnd = src.indexOf("\n", at);
  let raw = src.slice(at, lineEnd === -1 ? src.length : lineEnd);
  // Only a space before `#` ends an unquoted value as a comment; the marks after it are
  // dropped, and the value ends at whatever whitespace it was followed by.
  const comment = raw.indexOf(" #");
  if (comment !== -1) raw = raw.slice(0, comment);
  return {
    raw: raw.replace(GO_TRAILING_SPACE, ""),
    rest: lineEnd === -1 ? src.length : lineEnd + 1,
    quote: null,
  };
}

/**
 * True when the file says a value Compose would interpolate, and so refuses it: every
 * interpolation of a value resolves against more than this file alone can answer for, so any
 * `$` Compose would not read as a literal one fails the whole file, whatever it would resolve
 * to. A single-quoted value holds no interpolation at all. In a double-quoted value `$$` and
 * `\$` are literal dollars; elsewhere only `$$` is, since a backslash in an unquoted value is
 * ordinary text and hides nothing.
 */
function composeRefusesValue(raw: string, quote: "'" | '"' | null): boolean {
  if (quote === "'") return false;
  const double = quote === '"';
  let at = 0;
  while (at < raw.length) {
    const char = raw[at]!;
    if (double && char === "\\") {
      // An escape hides the next character, so `\$` is a literal `$`.
      at += 2;
      continue;
    }
    if (char !== "$") {
      at += 1;
      continue;
    }
    // `$$` is a literal `$`; every other dollar starts an interpolation Compose would run.
    if (raw[at + 1] === "$") {
      at += 2;
      continue;
    }
    return true;
  }
  return false;
}
