import { graphemeSegments } from "unicode-segmenter/grapheme";

import type { ComposerMentionBinding } from "./composer-mention-bindings.js";
import { updateComposerMentionBindings } from "./composer-mention-bindings.js";
import type { ComposerMentionQuery, ComposerMentionRange } from "./composer-mentions.js";

export const SLASH_ACTIONS = [
  { id: "chat-settings" as const, label: "Chat Settings" },
  { id: "settings-general" as const, label: "Settings: General" },
  { id: "settings-usage" as const, label: "Settings: Usage" },
  { id: "diagnose" as const, label: "Diagnose reply" },
  /** `/btw`: a private side chat beside a bot's chat. */
  { id: "side-chat" as const, label: "btw: Side chat" },
] as const;

export type SlashActionId = (typeof SLASH_ACTIONS)[number]["id"];

export function isDiagnoseCommand(text: string): boolean {
  return text.trim().toLowerCase() === "/diagnose";
}

/** The words after a typed `/btw`, or null when the message is not one. */
export function sideChatQuestion(text: string): string | null {
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match ? (match[1] ?? "").trim() : null;
}

/** Keep inline mentions in the draft; each selected skill adds a leading `/name` line. */
export function serializeComposerPrompt(
  draft: string,
  skills: readonly { name: string }[],
): string {
  const body = draft.replace(/^\s+/, "");
  if (skills.length === 0) return body.trimEnd();
  const prefix = skills.map((skill) => `/${skill.name}`).join("\n");
  return body.trim().length > 0 ? `${prefix}\n${body}` : prefix;
}

export function truncateSlashDescription(value: string, max = 72): string {
  if (max < 1) return "";
  const text = value.replace(/\s+/g, " ").trim();
  const codePoints = Array.from(text);
  if (codePoints.length <= max) return text;

  // Reserve a code point for the ellipsis, then find a whole-grapheme boundary.
  const budget = codePoints.slice(0, max - 1).join("").length;
  let end = 0;
  for (const { index, segment } of graphemeSegments(text)) {
    const next = index + segment.length;
    if (next > budget) break;
    if (!segment.endsWith(" ")) end = next;
  }
  return `${text.slice(0, end)}…`;
}

/**
 * The `/query` before a collapsed caret: a `/` at the start or after whitespace on the caret's
 * line, so paths and URLs never open the menu, and never one inside a picked mention.
 * Mid-message the query is one word with no further `/`, so "yes / no", "is it 1 /" and
 * "run /tools/build" stay prose, though a bare `/` that opens its line lists the skills.
 * With only whitespace before the `/`, the query starts at 0,
 * since that is the start of the sent message.
 */
export function composerSlashQuery(
  text: string,
  selectionStart = text.length,
  selectionEnd = selectionStart,
  bindings: readonly ComposerMentionRange[] = [],
): ComposerMentionQuery | null {
  if (selectionStart !== selectionEnd) return null;
  if (/^(?:[\p{L}\p{N}_-]|\.[\p{L}\p{N}_])/u.test(text.slice(selectionStart))) return null;
  for (let slash = selectionStart - 1; slash >= 0 && text[slash] !== "\n"; slash--) {
    if (text[slash] !== "/" || (slash > 0 && !/\s/.test(text[slash - 1]!))) continue;
    if (bindings.some((binding) => slash >= binding.start && slash < binding.end)) return null;
    const query = text.slice(slash + 1, selectionStart);
    const start = text.slice(0, slash).trim() ? slash : 0;
    const opensLine = !text.slice(text.lastIndexOf("\n", slash) + 1, slash).trim();
    const word = /^[^\s/]+$/.test(query) || (opensLine && query === "");
    if (start ? !word : /^\s/.test(query)) return null;
    return { start, end: selectionStart, query };
  }
  return null;
}

/**
 * The rows the slash menu offers. Mid-message only skill names match, since descriptions would
 * match ordinary words, and actions stay at the start of the draft. `hidden` drops actions the
 * open chat does not support.
 */
export function composerSlashOptions<S extends { id: string; name: string; description: string }>(
  query: ComposerMentionQuery,
  skills: readonly S[],
  actionLabel: (action: (typeof SLASH_ACTIONS)[number]) => string,
  selected: readonly S[] = [],
  hidden: readonly SlashActionId[] = [],
) {
  const needle = query.query.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(needle);
  const attached = new Set(selected.map((skill) => skill.id));
  const atStart = query.start === 0;
  return {
    skills: skills
      .filter(
        (skill) =>
          !attached.has(skill.id) &&
          (!needle || matches(skill.name) || (atStart && matches(skill.description))),
      )
      .slice(0, 8),
    actions: atStart
      ? SLASH_ACTIONS.filter(
          (action) =>
            !hidden.includes(action.id) &&
            (!needle || matches(action.label) || matches(actionLabel(action))),
        )
      : [],
  };
}

/** The draft without its `/query` and one space that would double up, keeping the words and mentions around it. */
export function removeComposerSlashQuery(
  text: string,
  query: ComposerMentionQuery,
  bindings: readonly ComposerMentionBinding[],
) {
  const spaced =
    text[query.end] === " " && (query.start === 0 || /\s/.test(text[query.start - 1]!));
  const removed = { start: query.start, end: query.end + (spaced ? 1 : 0) };
  const next = text.slice(0, removed.start) + text.slice(removed.end);
  return {
    text: next,
    bindings: updateComposerMentionBindings(text, next, bindings, { before: [removed] }),
    caret: query.start,
  };
}
