import {
  BACKGROUND_HELPER_TRIGGER,
  containsMeetingTranscript,
  HELPER_RESULT_TRIGGER,
} from "@rakazo/core";
import { sitesInText, urlSite } from "@rakazo/core/egress";

/**
 * Where an action's targets came from, worked out by the server rather than asked of the reviewer.
 * A target is a recipient's address, a site the action reaches, or a payee or account named in
 * its arguments. One that outside content the run read (an email, page, file or tool result) holds
 * and the owner's own words do not was most likely chosen by that content, which the reviewer
 * cannot see.
 */

/** Keys whose values are what the action says or stores, not where it goes. */
const FREE_TEXT_WORD =
  /^(?:(?:body|text|html|markdown|content|message|subject|description|reason|note|comment|title|summary|prompt|caption|query|instruction)s?|values|rows|cells|records)$/;
/** Splits a key into words at separators and camelCase boundaries: `htmlBody` is `html`, `body`. */
const KEY_WORD_BREAK = /[^\p{L}\p{N}]+|(?<=\p{Ll}|\p{N})(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u;
/** Longest one-run key read as a compound; a longer one is a single word, never split. */
const MAX_COMPOUND_CHARS = 24;
const isFreeTextWord = (word: string) => FREE_TEXT_WORD.test(word);
/** A lowercase run such as `htmlbody` or `plaintext`: an optional plain/raw/rich, then free-text words. */
function isFreeTextCompound(word: string): boolean {
  if (word.length > MAX_COMPOUND_CHARS || word !== word.toLowerCase()) return false;
  for (let split = 2; split < word.length - 1; split++) {
    const head = word.slice(0, split);
    const tail = word.slice(split);
    if ((isFreeTextWord(head) || /^(?:plain|raw|rich)$/.test(head)) && isFreeTextWord(tail))
      return true;
  }
  return false;
}
/** Whole words only, so `context_email` and `footnote_url` still name where an action goes. */
const isFreeTextKey = (key: string) =>
  key
    .split(KEY_WORD_BREAK)
    .some((word) => isFreeTextWord(word.toLowerCase()) || isFreeTextCompound(word));
/** Keys that name who is paid or credited by name or account number rather than by address. */
const PARTY_KEY = /payee|merchant|vendor|beneficiary|iban|account|grantee/i;
/** Checked one token at a time, anchored, so a long argument is read in linear time. */
const EMAIL = /^[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u;
const TOKEN_SEPARATORS = /[\s,;<>()[\]"'`]+/;
/** A character that can continue an address, host or account, so a match must not touch one. */
const ADDRESS_CHAR = /[\p{L}\p{N}_%+@-]/u;
const MIN_PARTY_CHARS = 3;
const MIN_ACCOUNT_DIGITS = 5;
const MAX_PARTY_CHARS = 120;
const MAX_ARG_DEPTH = 6;
/** Enough for a batch's recipients without burying the reviewer's input. */
const MAX_TARGETS = 10;
/** What a run keeps of the outside content it read, newest last. */
export const MAX_OUTSIDE_TEXT_CHARS = 400_000;

const normalize = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");

type Target = { value: string; site?: string };

/** The targets in a call's arguments, normalized for comparison. A URL's target is its host. */
export function actionTargets(args: Record<string, unknown>): Target[] {
  const targets = new Map<string, Target>();
  const add = (target: Target) => targets.set(target.value, target);
  const walk = (node: unknown, key: string, depth: number) => {
    if (depth > MAX_ARG_DEPTH) return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, key, depth + 1);
    } else if (node && typeof node === "object") {
      for (const [childKey, child] of Object.entries(node)) walk(child, childKey, depth + 1);
    } else if (typeof node === "number" && PARTY_KEY.test(key)) {
      // An account number typed as a number is still where the money goes.
      if (Number.isInteger(node) && String(Math.abs(node)).length >= MIN_ACCOUNT_DIGITS)
        add({ value: String(node) });
    } else if (typeof node === "string" && node.trim() && !isFreeTextKey(key)) {
      const value = node.trim();
      const site = urlSite(value);
      const emails = value.includes("@")
        ? value
            .split(TOKEN_SEPARATORS)
            .filter((token) => EMAIL.test(token))
            .map(normalize)
        : [];
      if (site) add({ value: new URL(value).hostname, site });
      else if (emails.length) for (const email of emails) add({ value: email });
      else if (
        PARTY_KEY.test(key) &&
        value.length >= MIN_PARTY_CHARS &&
        value.length <= MAX_PARTY_CHARS
      )
        add({ value: normalize(value) });
    }
  };
  walk(args, "", 0);
  return [...targets.values()];
}

/**
 * The targets of a call that outside content holds and the owner's own words do not. `outsideText`
 * is what `appendOutsideText` kept of that content. A host the owner linked or named the site of
 * counts as the owner's.
 */
export function outsideOnlyTargets(
  args: Record<string, unknown>,
  sources: { ownerWords: readonly string[]; outsideText: string },
): string[] {
  if (!sources.outsideText) return [];
  const words = sources.ownerWords.join("\n");
  const owner = normalize(words);
  // Every target is checked: one left out would let an outside-chosen recipient hide behind
  // owner-known ones. Review arguments are already capped in size, which bounds this work.
  const targets = actionTargets(args);
  const ownerSites = targets.some((target) => target.site) ? sitesInText(words) : new Set();
  return targets
    .filter(
      ({ value, site }) =>
        containsWhole(sources.outsideText, value) &&
        !containsWhole(owner, value) &&
        !(site && ownerSites.has(site)),
    )
    .map(({ value }) => value)
    .slice(0, MAX_TARGETS);
}

/**
 * Whether `text` holds `value` as a whole address, host or name: `alice@corp.co` is not in
 * `alice@corp.com`, and `lumen.co` is not in `pay.lumen.com`. A trailing full stop ends a sentence.
 */
function containsWhole(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
    const before = text[at - 1];
    const after = text[at + value.length];
    const next = text[at + value.length + 1];
    const touchesBefore = before !== undefined && (before === "." || ADDRESS_CHAR.test(before));
    const touchesAfter =
      after !== undefined &&
      (ADDRESS_CHAR.test(after) ||
        (after === "." && next !== undefined && ADDRESS_CHAR.test(next)));
    if (!touchesBefore && !touchesAfter) return true;
  }
  return false;
}

/** The text in outside content (a tool result, a message), normalized for `outsideOnlyTargets`. */
export function outsideTextOf(content: unknown): string {
  const parts: string[] = [];
  // The whole result is read: padding before a recipient must not push it out of reach.
  const walk = (node: unknown, depth: number) => {
    if (depth > MAX_ARG_DEPTH * 2) return;
    if (typeof node === "string") parts.push(node);
    // An account number in a structured result can be a call's target too.
    else if (typeof node === "number") parts.push(String(node));
    else if (Array.isArray(node)) for (const item of node) walk(item, depth + 1);
    else if (node && typeof node === "object") {
      // An image's bytes hold no names.
      if ((node as { type?: unknown }).type === "image") return;
      for (const child of Object.values(node)) walk(child, depth + 1);
    }
  };
  walk(content, 0);
  return normalize(parts.join("\n"));
}

/**
 * Whether a run's task prompt may hold someone else's words: a run someone else or a helper
 * started, or a routine, whose task carries the note of what its watch read. Such a task counts
 * as outside content, and only `loadOwnerWords` (a routine's instructions without the note) as
 * the owner's. The one rule for both sides of the target check.
 */
export function taskPromptIsOutside(
  run: { trigger: string },
  ownerStartedRun: boolean,
  prompt: string,
): boolean {
  return (
    containsMeetingTranscript(prompt) ||
    !ownerStartedRun ||
    run.trigger === "routine" ||
    run.trigger === BACKGROUND_HELPER_TRIGGER ||
    run.trigger === HELPER_RESULT_TRIGGER
  );
}

/** Adds newly read outside text to what a run keeps, dropping the oldest past the cap. */
export function appendOutsideText(kept: string, content: unknown): string {
  const text = outsideTextOf(content);
  if (!text.trim()) return kept;
  return (kept ? `${kept}\n${text}` : text).slice(-MAX_OUTSIDE_TEXT_CHARS);
}

/** Same suffix as sequential appends, without copying the window for every result. */
export function replayOutsideText(prefix: string[], newestFirst: Iterable<unknown>): string {
  const parts: string[] = [];
  let remaining = MAX_OUTSIDE_TEXT_CHARS;
  for (const content of newestFirst) {
    const text = outsideTextOf(content);
    if (!text.trim()) continue;
    parts.push(text);
    remaining -= text.length + 1;
    if (remaining < 0) break;
  }
  if (remaining >= 0) {
    const earlier = prefix.reduce<string>(appendOutsideText, "");
    if (earlier) parts.push(earlier);
  }
  return parts.reverse().join("\n").slice(-MAX_OUTSIDE_TEXT_CHARS);
}
