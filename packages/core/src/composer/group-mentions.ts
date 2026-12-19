export type GroupMemberRef = {
  id: string;
  name: string;
};

export function memberName(
  members: readonly { botId: string; name: string }[] | undefined,
  botId: string | undefined,
): string | undefined {
  if (!botId || !members) return undefined;
  return members.find((member) => member.botId === botId)?.name;
}

export function botDisplayName(
  members: readonly { botId: string; name: string }[] | undefined,
  bots: readonly { id: string; name: string }[],
  botId: string | undefined,
): string | undefined {
  return memberName(members, botId) ?? bots.find((bot) => bot.id === botId)?.name;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Chinese, Japanese and Korean, whose text runs straight on from a name ("@Writer你看下"), with
 * the long-vowel mark ("スー"), which Unicode files under no single script.
 */
export const CJK_CHAR =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\u30fc\\uff70]";
// Any other letter, a digit, "_" or "-" joins a name to the text around it. CJK text ends a name
// only after a name that does not itself end in CJK: "@Writer你看下" names Writer, but "@王五" is
// not "@王".
const NAME_CHAR = `(?!${CJK_CHAR})[\\p{L}\\p{N}_-]`;
const WORD_CHAR = "[\\p{L}\\p{N}_-]";
const STARTS_IN_CJK = new RegExp(`^${CJK_CHAR}`, "u");
const ENDS_IN_CJK = new RegExp(`${CJK_CHAR}$`, "u");
const JOINS_BEFORE = new RegExp(`${NAME_CHAR}$`, "u");
const JOINS_AFTER = new RegExp(`^${NAME_CHAR}`, "u");
const JOINS_AFTER_CJK = new RegExp(`^${WORD_CHAR}`, "u");

/** What may not follow `name` for a mention of it to end there. */
function nameEnd(name: string, runsOn: boolean): string {
  return !runsOn && ENDS_IN_CJK.test(name) ? WORD_CHAR : NAME_CHAR;
}

/** Whether a mention from `start` to `end` stands apart from the text around it. */
export function mentionStandsAlone(text: string, start: number, end: number): boolean {
  const joinsAfter = ENDS_IN_CJK.test(text.slice(Math.max(start, end - 2), end))
    ? JOINS_AFTER_CJK
    : JOINS_AFTER;
  return (
    !JOINS_BEFORE.test(text.slice(Math.max(0, start - 2), start)) &&
    !joinsAfter.test(text.slice(end, end + 2))
  );
}

/**
 * Compiled mention patterns by source. The composer scans the draft on every caret move, and
 * JavaScriptCore keeps a compiled pattern only while a live RegExp holds it, so a pattern built
 * per call is parsed again after every garbage collection. Every name adds its own Unicode
 * classes, so a workspace's pattern is a few thousand characters.
 */
const mentionPatterns = new Map<string, RegExp>();

function mentionPattern(source: string): RegExp {
  let pattern = mentionPatterns.get(source);
  if (!pattern) {
    pattern = new RegExp(source, "giu");
    if (mentionPatterns.size >= 16) mentionPatterns.clear();
    mentionPatterns.set(source, pattern);
  }
  return pattern;
}

/**
 * Where text names one of `names` with `@`. Each mention takes its longest name. A name in
 * `runsOn`, a word for everyone, may run straight into CJK text even when it ends in CJK
 * ("请@所有人看下").
 */
export function mentionSpans(
  text: string,
  names: readonly string[],
  runsOn: readonly string[] = [],
): { start: number; end: number; name: string }[] {
  const sorted = [...new Set(names.map((name) => name.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  if (sorted.length === 0) return [];
  const free = new Set(runsOn.map((name) => name.trim().toLowerCase()));
  const alternatives = sorted
    .map((name) => `${escapeRegExp(name)}(?!${nameEnd(name, free.has(name.toLowerCase()))})`)
    .join("|");
  const pattern = mentionPattern(`(?<!${NAME_CHAR})@(${alternatives})`);
  return [...text.matchAll(pattern)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    name: match[1]!,
  }));
}

/** Keep the saved addressee visible after a rename without repeating the mention in Markdown. */
export function handoffText(
  block: { text: string; toBotName?: string },
  recipient: string | undefined,
) {
  const to =
    recipient && block.toBotName && recipient !== block.toBotName
      ? `${recipient} (${block.toBotName})`
      : (recipient ?? block.toBotName);
  // A renamed bot's current name may match only part of an older mention.
  const name = block.toBotName ?? recipient;
  const mention = name ? mentionSpans(block.text, [name])[0] : undefined;
  if (mention?.start !== 0) return { to, body: block.text };
  const rest = block.text.slice(mention.end);
  // Preserve scoped packages and other literal handles. Legacy names are only safe before a fence.
  const addressed = block.toBotName
    ? /^(?:\s|[,，:：、]|$)/.test(rest) || STARTS_IN_CJK.test(rest)
    : /^[ \t](?:`{3}|~~~)/.test(rest);
  const body = addressed ? rest.replace(/^[,，:：、]?[ \t]?/, "") : block.text;
  return { to, body };
}

/** Words that name every member. A member called "all" or "所有人" is named by that word instead. */
export function everyoneWords(memberNames: readonly string[]): string[] {
  const taken = new Set(memberNames.map((name) => name.trim().toLowerCase()));
  return ["everyone", ...["all", "所有人"].filter((word) => !taken.has(word))];
}

// A fence (``` or ~~~) that opens a line runs to a fence that opens a later line, or to the end,
// as the chat shows it; mid-sentence, only a closed pair of ``` is code. Inline code sits between
// equal runs of backticks on one line. Indented lines are code only after a blank line (or at the
// start) and when they don't begin a nested list item.
const CODE =
  /(?<=^[ \t]{0,3}|\n[ \t]{0,3})(```|~~~)[\s\S]*?(?:\n[ \t]{0,3}\1|(?![\s\S]))|```[\s\S]*?```|(?<!`)(?<ticks>`+)[^`\n](?:[^\n]*?[^`\n])??\k<ticks>(?!`)|(?:^|\n[ \t]*\n)(?: {4}|\t)(?![ \t]*(?:[-*+]|\d+[.)])\s).*(?:\n(?: {4}|\t).*)*/g;
// A link, with or without its scheme ("x.com/path"), runs to the next space, full-width punctuation
// ("x.com/a，@所有人"), closing bracket or quote ("[docs](https://x.com/a)@all"). Chinese text
// can sit inside its path ("x.com/你好@all").
const LINK =
  /(?:\bhttps?:\/\/|\bwww\.|(?<![\w.-])(?=([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}))\1\/)[^\s\u3000-\u303f\uff00-\uff65)\]>"']*/giu;

// A Markdown link, `[label](target)`, including the page link a message about a page starts with.
// Its label shows as the link, such as a page's title, not as a mention. An escaped `\[` opens
// none, so no run of them makes the search quadratic.
const LABELED_LINK = /(?<!\\)\[(?:\\.|[^\\[\]\n])*\]\([^\s()]+\)/g;

/** The code and links in `text`, merged and in order, found once however many mentions it has. */
function quotedRanges(text: string): [number, number][] {
  const found = [...text.matchAll(CODE), ...text.matchAll(LINK), ...text.matchAll(LABELED_LINK)]
    .map((match): [number, number] => [match.index, match.index + match[0].length])
    .sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const [start, end] of found) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function insideRanges(ranges: readonly [number, number][], position: number): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = ranges[middle]!;
    if (position < start) high = middle - 1;
    else if (position >= end) low = middle + 1;
    else return true;
  }
  return false;
}

/**
 * The names a group message mentions, as written, each read once with its longest name. "all" and
 * "所有人" turn up in ordinary text far more than "everyone", so they don't count in code or as part
 * of a link, an address or a package: "x.com/@all", "a@all.com", "@all/pkg".
 */
export function groupMentionNames(text: string, memberNames: readonly string[]): string[] {
  const words = everyoneWords(memberNames);
  let quoted: [number, number][] | undefined;
  return mentionSpans(text, [...words, ...memberNames], words)
    .filter((span) => {
      const word = span.name.toLowerCase();
      if (word === "everyone" || !words.includes(word)) return true;
      if (/[/\\.@+]/.test(text[span.start - 1] ?? "")) return false;
      if (/^[./\\][\p{L}\p{N}_-]/u.test(text.slice(span.end, span.end + 3))) return false;
      quoted ??= quotedRanges(text);
      return !insideRanges(quoted, span.start);
    })
    .map((span) => span.name);
}

export function hasMentionToken(text: string, name: string): boolean {
  return mentionSpans(text, [name]).length > 0;
}

type GroupTargetInput = {
  text: string;
  members: GroupMemberRef[];
  /** Bot ids from typed mention chips (non-members are ignored for wake). */
  explicitMentions?: string[];
};

/** Members a message names (chip, @Name or a word for everyone). Empty when it names nobody. */
export function mentionedGroupBotIds(input: GroupTargetInput): string[] {
  const membersById = new Map(input.members.map((member) => [member.id, member]));
  const targetIds = new Set<string>();
  const selectedNamePatterns: RegExp[] = [];
  const exactNamePattern = (name: string) => new RegExp(`^${escapeRegExp(name.trim())}$`, "iu");

  for (const mentionId of input.explicitMentions ?? []) {
    // Out-of-chat bots stay as @Name in the prompt; only members are woken here.
    const member = membersById.get(mentionId);
    if (!member) continue;
    targetIds.add(member.id);
    selectedNamePatterns.push(exactNamePattern(member.name));
  }

  const memberNames = input.members.map((member) => member.name);
  const everyone = everyoneWords(memberNames);
  // Read each mention once, with its longest name, so a full name cannot also wake its prefix.
  const mentions = groupMentionNames(input.text, memberNames);
  const isMentioned = (name: string) => {
    const exactName = exactNamePattern(name);
    return mentions.some((mention) => exactName.test(mention));
  };

  if (everyone.some(isMentioned)) {
    for (const member of input.members) targetIds.add(member.id);
  } else {
    for (const member of input.members) {
      // The chip already identifies the intended bot for this name.
      const name = member.name.trim();
      if (isMentioned(name) && !selectedNamePatterns.some((pattern) => pattern.test(name))) {
        targetIds.add(member.id);
      }
    }
  }

  return [...targetIds];
}

/** Explicit targets win over replies. Only an untargeted broadcast lets every member stay silent. */
export function resolveGroupTargets(input: GroupTargetInput, replied?: string) {
  const mentioned = mentionedGroupBotIds(input);
  if (mentioned.length) return { botIds: mentioned, namesNobody: false };
  if (replied && input.members.some((member) => member.id === replied))
    return { botIds: [replied], namesNobody: false };
  return { botIds: input.members.map((member) => member.id), namesNobody: true };
}

export function inferHandoffTargetName(prompt: string): string | undefined {
  const handoffMatch =
    /hand(?:\s+this|\s+off|\s+it)?\s+to\s+@?([A-Za-z0-9][A-Za-z0-9_-]{0,39})/i.exec(prompt) ??
    /@([A-Za-z0-9][A-Za-z0-9_-]{0,39})\s+take/i.exec(prompt);
  return handoffMatch?.[1];
}

export function inferHandoffTargetBotId(
  prompt: string,
  members: GroupMemberRef[],
): string | undefined {
  const handedTo = members.find((member) => {
    const escaped = escapeRegExp(member.name.trim());
    return escaped
      ? new RegExp(`\\bto\\s+@?${escaped}(?![\\p{L}\\p{N}_-])`, "iu").test(prompt)
      : false;
  });
  if (handedTo) return handedTo.id;
  const mentioned = members.find((member) => hasMentionToken(prompt, member.name));
  if (mentioned) return mentioned.id;
  const name = inferHandoffTargetName(prompt)?.toLowerCase();
  return name ? members.find((member) => member.name.toLowerCase() === name)?.id : undefined;
}
