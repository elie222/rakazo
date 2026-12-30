import type {
  BotAvatarSet,
  Connection,
  ConnectionCatalogItem,
  MentionTargetInput,
} from "@rakazo/contracts";
import { displayName } from "../bots/display-name.js";
import type { CronLabels } from "../routines/schedule.js";
import { ENGLISH_CRON_LABELS, formatCron } from "../routines/schedule.js";
import { CJK_CHAR, everyoneWords, mentionSpans, mentionStandsAlone } from "./group-mentions.js";

export const COMPOSER_MENTION_KINDS = [
  "bot",
  "group",
  "routine",
  "connector",
  "person",
  "everyone",
] as const;

export type ComposerMentionKind = (typeof COMPOSER_MENTION_KINDS)[number];

export type ComposerMentionRange = { start: number; end: number };

/** Chip selected in the composer `@` picker. */
export type ComposerMention = {
  kind: ComposerMentionKind;
  id: string;
  name: string;
  /** Exact prompt occurrences for client-side action-token cleanup. */
  ranges?: ComposerMentionRange[];
  subtitle?: string;
  color?: string;
  avatarSet?: BotAvatarSet;
  /** Owning bot for routine chips (test-run lands on that bot). */
  botId?: string;
  /** Connected connection row id when kind is connector + connected. */
  connectionId?: string;
  authStatus?: "connected" | "needs_auth";
  /** App logo URL for connector mentions when available. */
  logo?: string | null;
  /** On `everyone`: the words that name it in this group (see everyoneWords). */
  aliases?: readonly string[];
  /** Catalog position before promoting group members for the empty picker. */
  searchOrder?: number;
};

export function canMentionTeammates(bot?: { conversationMode?: string; access?: string }) {
  return bot?.conversationMode === "shared" && bot.access !== "selected";
}

export type MentionPickerBot = {
  id: string;
  name: string;
  color?: string;
  avatarSet?: BotAvatarSet;
};
export type MentionPickerGroup = { id: string; name: string };
export type MentionPickerRoutine = {
  id: string;
  name: string;
  crons: string[];
  botId: string;
  botName?: string;
};
export type MentionPickerConnector = {
  id: string;
  name: string;
  authStatus: "connected" | "needs_auth";
  connectionId?: string;
  logo?: string | null;
};

function catalogLogoFor(
  row: Pick<Connection, "displayName" | "provider"> & { connectorId?: string },
  catalog: readonly (Pick<ConnectionCatalogItem, "slug" | "name"> & {
    connectorId?: string;
    logo?: string | null;
  })[],
): string | null | undefined {
  const provider = row.provider.toLowerCase();
  const display = row.displayName.toLowerCase();
  const exact = row.connectorId
    ? catalog.find(
        (item) =>
          item.connectorId === row.connectorId && item.slug.toLowerCase() === provider && item.logo,
      )
    : undefined;
  if (exact?.logo) return exact.logo;
  const fallback = catalog.find(
    (item) =>
      item.logo && (item.slug.toLowerCase() === provider || item.name.toLowerCase() === display),
  );
  return fallback?.logo;
}

/**
 * Real user connections only (never unconnected catalog apps), connected first then connections
 * needing auth. The catalog is used only to attach app logos when available.
 */
export function mentionConnectorsFrom(
  connections: readonly (Pick<Connection, "id" | "displayName" | "provider" | "status"> & {
    connectorId?: string;
  })[],
  catalog: readonly (Pick<ConnectionCatalogItem, "slug" | "name"> & {
    connectorId?: string;
    logo?: string | null;
    connected?: boolean;
    noAuth?: boolean;
  })[] = [],
): MentionPickerConnector[] {
  const connected: MentionPickerConnector[] = [];
  const needsAuth: MentionPickerConnector[] = [];
  for (const row of connections) {
    const logo = catalogLogoFor(row, catalog);
    const isConnected = row.status === "connected";
    const entry: MentionPickerConnector = {
      id: row.id,
      name: row.displayName,
      authStatus: isConnected ? "connected" : "needs_auth",
      ...(isConnected ? { connectionId: row.id } : {}),
      ...(logo ? { logo } : {}),
    };
    if (isConnected) connected.push(entry);
    else needsAuth.push(entry);
  }
  return [...connected, ...needsAuth];
}

export function mentionChipKey(mention: Pick<ComposerMention, "kind" | "id">): string {
  return `${mention.kind}:${mention.id}`;
}

type MentionName = { name: string; kind?: string; ambiguous?: boolean };

/** Recognize each full mention once, so a name is not also its shorter prefix. */
function composerMentionSpans(text: string, mentions: readonly MentionName[]) {
  return mentionSpans(
    text,
    mentions.map((mention) => mention.name),
    mentions.filter((mention) => mention.kind === "everyone").map((mention) => mention.name),
  ).map((span) => ({ ...span, name: span.name.toLowerCase() }));
}

// A name being typed starts after a space or, as in "请@Wr", Chinese, Japanese or Korean text.
const PARTIAL_MENTION = new RegExp(
  `(?:^|\\s|${CJK_CHAR})@((?:[\\p{L}\\p{M}\\p{N}_\\u200c\\u30fb-]|\\u200d)*)$`,
  "u",
);

/** The active @query at a collapsed caret, including its full recognized name. */
export type ComposerMentionQuery = { start: number; end: number; query: string };

export function composerMentionQuery(
  text: string,
  selectionStart = text.length,
  selectionEnd = selectionStart,
  knownMentions: readonly MentionName[] = [],
  bindings: readonly (ComposerMentionRange & { mention: MentionName })[] = [],
): ComposerMentionQuery | null {
  if (selectionStart !== selectionEnd || selectionStart < 0 || selectionStart > text.length)
    return null;
  const bound = bindings.find((span) => selectionStart > span.start && selectionStart <= span.end);
  if (bound)
    return {
      start: bound.start,
      end: bound.end,
      query: text.slice(bound.start + 1, selectionStart),
    };
  const recognized = composerMentionSpans(text, knownMentions).find(
    (span) => selectionStart > span.start && selectionStart <= span.end,
  );
  if (recognized) return { ...recognized, query: text.slice(recognized.start + 1, selectionStart) };
  const match = PARTIAL_MENTION.exec(text.slice(0, selectionStart));
  if (!match) return null;
  const query = match[1] ?? "";
  const start = selectionStart - query.length - 1;
  const rest =
    /^(?:[\p{L}\p{M}\p{N}_\u200c\u30fb-]|\u200d)*/u.exec(text.slice(selectionStart))?.[0] ?? "";
  // CJK prose need not have spaces. Extend into it only as far as a known name matches.
  const cjk = rest.search(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u,
  );
  if (cjk < 0) return { start, end: selectionStart + rest.length, query };
  let end = selectionStart + cjk;
  const typed = text.slice(start + 1, selectionStart + rest.length);
  for (const { name } of knownMentions) {
    const candidate = name.trim();
    let matched = 0;
    for (const character of typed) {
      if (
        candidate.slice(matched, matched + character.length).toLowerCase() !==
        character.toLowerCase()
      )
        break;
      matched += character.length;
    }
    if (matched >= query.length) end = Math.max(end, start + 1 + matched);
  }
  return { start, end, query };
}

function pickerWords(value: string): string[] {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().split(/\s+/).filter(Boolean);
}

/**
 * Picker order for a typed query: every query word must appear in the name, a word that starts
 * a name word counts more than one inside it, and ties keep the given order. `everyone` also
 * answers to its `aliases`. An empty query keeps every target in order.
 */
export function filterComposerMentionTargets<
  T extends Pick<ComposerMention, "kind" | "name" | "aliases" | "searchOrder">,
>(targets: readonly T[], query: string): T[] {
  const words = pickerWords(query);
  if (words.length === 0) return [...targets];
  const scored = targets.flatMap((target, index) => {
    const nameWords = pickerWords(target.name);
    const name = nameWords.join(" ");
    let score = 0;
    for (const word of words) {
      if (
        target.kind === "everyone" &&
        (target.aliases ?? [target.name]).some((alias) => alias.startsWith(word))
      ) {
        score += 2;
      } else if (nameWords.some((nameWord) => nameWord.startsWith(word))) {
        score += 2;
      } else if (name.includes(word)) {
        score += 1;
      } else {
        return [];
      }
    }
    return [{ target, index: target.searchOrder ?? index, score }];
  });
  return scored.sort((a, b) => b.score - a.score || a.index - b.index).map(({ target }) => target);
}

/** A sent message's text cut into plain runs and the `@Name` runs that name a known target. */
export type MentionTextPart<T> = { text: string; target?: T };

export function splitMentionText<T extends MentionName>(
  text: string,
  targets: readonly T[],
): MentionTextPart<T>[] {
  const spans = composerMentionSpans(text, targets);
  if (spans.length === 0) return [{ text }];
  const parts: MentionTextPart<T>[] = [];
  let index = 0;
  for (const span of spans) {
    const target = targets.find((candidate) => candidate.name.trim().toLowerCase() === span.name);
    // Match the full name before discarding ambiguity so a shorter prefix cannot win.
    if (!target || target.ambiguous) continue;
    if (span.start > index) parts.push({ text: text.slice(index, span.start) });
    parts.push({ text: text.slice(span.start, span.end), target });
    index = span.end;
  }
  if (index < text.length) parts.push({ text: text.slice(index) });
  return parts;
}

export function completeComposerMention(
  text: string,
  query: ComposerMentionQuery,
  mention: MentionName,
): { text: string; caret: number } {
  const suffix = text.slice(query.end);
  const token = `@${mention.name}`;
  const separator = !suffix || !mentionStandsAlone(token + suffix, 0, token.length) ? " " : "";
  return {
    text: `${text.slice(0, query.start)}${token}${separator}${suffix}`,
    caret: query.start + token.length + (separator || suffix.startsWith(" ") ? 1 : 0),
  };
}

/** Remove selected full tokens without rewriting surrounding text or whitespace. */
export function removeComposerMention(
  text: string,
  mention: MentionName,
  knownMentions: readonly MentionName[] = [],
): string {
  const spans = composerMentionSpans(text, [...knownMentions, mention]);
  let result = text;
  for (const span of spans.reverse()) {
    if (span.name === mention.name.trim().toLowerCase()) {
      result = result.slice(0, span.start) + result.slice(span.end);
    }
  }
  return result;
}

function removeSendMention(text: string, { start, end }: ComposerMentionRange): string {
  // Consume at most one separator introduced around a removed chip. Other spaces, tabs
  // and line endings can be meaningful in code, Markdown, and quoted text.
  if (text[end] === " " && (text[start - 1] === " " || start === 0 || text[start - 1] === "\n")) {
    end += 1;
  } else if (text[start - 1] === " " && (end === text.length || /[\r\n]/.test(text[end] ?? ""))) {
    start -= 1;
  }
  return text.slice(0, start) + text.slice(end);
}

function stripSendMentionName(
  text: string,
  mentionName: string,
  knownMentions: readonly MentionName[],
): string {
  const normalized = mentionName.trim().toLowerCase();
  if (!normalized) return text;
  const spans = composerMentionSpans(text, [...knownMentions, { name: normalized }]);
  for (const span of spans.reverse()) {
    if (span.name === normalized) text = removeSendMention(text, span);
  }
  return text;
}

export function stripMentionToken(
  text: string,
  mentionName: string,
  knownMentions: readonly MentionName[] = [],
): string {
  return stripSendMentionName(text, mentionName, knownMentions).trim();
}

export function stripMentionKinds(
  text: string,
  mentions: readonly Pick<ComposerMention, "kind" | "name" | "ranges">[],
  kinds: readonly ComposerMentionKind[],
): string {
  const ranges = mentions
    .filter((mention) => kinds.includes(mention.kind))
    .flatMap((mention) =>
      (mention.ranges ?? []).filter(
        (range) =>
          Number.isInteger(range.start) &&
          Number.isInteger(range.end) &&
          range.start >= 0 &&
          range.end <= text.length &&
          text.slice(range.start, range.end) === `@${mention.name}`,
      ),
    )
    .sort((a, b) => b.start - a.start);
  let result = text;
  let previousStart = text.length;
  for (const range of ranges) {
    if (range.end > previousStart) continue;
    result = removeSendMention(result, range);
    previousStart = range.start;
  }
  for (const mention of mentions) {
    if (kinds.includes(mention.kind) && mention.ranges === undefined) {
      result = stripSendMentionName(result, mention.name, mentions);
    }
  }
  return result.trim();
}

export function partitionComposerMentions(mentions: readonly ComposerMention[]) {
  const bots: ComposerMention[] = [];
  const groups: ComposerMention[] = [];
  const routines: ComposerMention[] = [];
  const connectors: ComposerMention[] = [];
  let everyone = false;
  for (const mention of mentions) {
    if (mention.kind === "bot") bots.push(mention);
    else if (mention.kind === "group") groups.push(mention);
    else if (mention.kind === "routine") routines.push(mention);
    else if (mention.kind === "connector") connectors.push(mention);
    else if (mention.kind === "everyone") everyone = true;
  }
  return { bots, groups, routines, connectors, everyone };
}

/** Payload entries for `threads/send` mentions (legacy bare bot ids still accepted). */
export function toThreadMentionPayload(mentions: readonly ComposerMention[]): MentionTargetInput[] {
  const payload: MentionTargetInput[] = [];
  for (const mention of mentions) {
    if (mention.kind === "everyone") continue;
    if (mention.kind !== "connector") {
      payload.push({ kind: mention.kind, id: mention.id });
      continue;
    }
    if (mention.authStatus === "needs_auth") continue;
    const connectionId = mention.connectionId ?? mention.id;
    if (!connectionId || connectionId.startsWith("catalog:")) continue;
    payload.push({ kind: "connector", id: connectionId });
  }
  return payload;
}

export function connectorIntentLine(names: readonly string[]): string {
  const unique = [...new Set(names.map((name) => name.trim()).filter(Boolean))];
  if (unique.length === 0) return "";
  return `Use these connectors if relevant: ${unique.join(", ")}.`;
}

/** Names that need a client-side connector line (not yet a owned connection row). */
export function needsAuthConnectorNames(mentions: readonly ComposerMention[]): string[] {
  return mentions
    .filter((mention) => mention.kind === "connector" && mention.authStatus === "needs_auth")
    .map((mention) => mention.name);
}

export function appendConnectorIntent(text: string, names: readonly string[]): string {
  const line = connectorIntentLine(names);
  if (!line) return text.trim();
  const trimmed = text.trim();
  return trimmed ? `${trimmed}\n\n${line}` : line;
}

export function routineScheduleSubtitle(
  crons: readonly string[],
  botName?: string,
  labels: CronLabels = ENGLISH_CRON_LABELS,
): string {
  const schedule = crons.map((cron) => formatCron(cron, labels)).join(", ");
  const name = displayName(botName, "");
  if (name) return `${schedule} (${name})`;
  return schedule;
}

export function composerMentionGroup(
  currentGroupId: string | null | undefined,
  members?: readonly { botId: string; name: string }[],
) {
  return {
    currentGroupId,
    includeEveryone: Boolean(currentGroupId),
    groupMemberNames: members?.map((member) => member.name),
    groupMemberBotIds: members?.map((member) => member.botId),
  };
}

export function buildComposerMentionOptions(input: {
  query: string;
  bots: readonly MentionPickerBot[];
  groups: readonly MentionPickerGroup[];
  routines: readonly MentionPickerRoutine[];
  connectors: readonly MentionPickerConnector[];
  currentGroupId?: string | null;
  includeEveryone?: boolean;
  people?: readonly { userId: string; name: string; email: string }[];
  myUserId?: string;
  /**
   * The group's members. A member named "all" or "所有人" takes that word from `everyone`, as when
   * the message is routed (see everyoneWords); bots outside the group do not.
   */
  groupMemberNames?: readonly string[];
  groupMemberBotIds?: readonly string[];
  /** Localized schedule words for routine subtitles; English when omitted. */
  cronLabels?: CronLabels;
  /** When omitted, return every match (catalog build). When set, apply after query filter. */
  limit?: number;
}): ComposerMention[] {
  const query = input.query.trim().toLowerCase();
  const options: ComposerMention[] = [];

  const matches = (name: string) => !query || name.toLowerCase().startsWith(query);

  if (input.includeEveryone && matches("everyone")) {
    options.push({
      kind: "everyone",
      id: "everyone",
      name: "everyone",
      subtitle: "Everyone in this group",
      color: "#85858A",
      aliases: everyoneWords([
        ...(input.groupMemberNames ?? []),
        ...(input.people ?? []).map((person) => person.name),
      ]),
    });
  }

  if (input.people) {
    for (const person of input.people) {
      const name = person.name.trim();
      if (!name || person.userId === input.myUserId || !matches(name)) continue;
      const duplicate = input.people?.some(
        (other) => other.userId !== person.userId && other.name.trim() === name,
      );
      options.push({
        kind: "person",
        id: person.userId,
        name,
        subtitle: duplicate ? person.email : undefined,
      });
    }
  }
  const memberIds = new Set(!query && input.currentGroupId ? input.groupMemberBotIds : undefined);
  const otherBots: ComposerMention[] = [];
  const botOffset = options.length;
  for (const [index, bot] of input.bots.entries()) {
    const name = displayName(bot.name, "Bot");
    if (!matches(name)) continue;
    const target = !memberIds.size || memberIds.has(bot.id) ? options : otherBots;
    target.push({
      kind: "bot",
      id: bot.id,
      name,
      subtitle: "Bot",
      color: bot.color,
      avatarSet: bot.avatarSet,
      ...(memberIds.size ? { searchOrder: botOffset + index } : {}),
    });
  }
  for (const bot of otherBots) options.push(bot);

  for (const connector of input.connectors) {
    if (!matches(connector.name)) continue;
    options.push({
      kind: "connector",
      id: connector.id,
      name: connector.name,
      connectionId: connector.connectionId,
      authStatus: connector.authStatus,
      ...(connector.logo ? { logo: connector.logo } : {}),
      subtitle: connector.authStatus === "connected" ? "Connected" : "Needs auth",
    });
  }

  for (const group of input.groups) {
    if (input.currentGroupId && group.id === input.currentGroupId) continue;
    const name = displayName(group.name, "Group");
    if (!matches(name)) continue;
    options.push({
      kind: "group",
      id: group.id,
      name,
      subtitle: "Group",
    });
  }

  const routineNameCounts = new Map<string, number>();
  for (const routine of input.routines) {
    const key = displayName(routine.name, "Routine").toLowerCase();
    routineNameCounts.set(key, (routineNameCounts.get(key) ?? 0) + 1);
  }
  for (const routine of input.routines) {
    const name = displayName(routine.name, "Routine");
    if (!matches(name)) continue;
    const duplicate = (routineNameCounts.get(name.toLowerCase()) ?? 0) > 1;
    options.push({
      kind: "routine",
      id: routine.id,
      name,
      botId: routine.botId,
      subtitle: routineScheduleSubtitle(
        routine.crons,
        duplicate ? routine.botName : undefined,
        input.cronLabels,
      ),
    });
  }

  if (input.limit == null) return options;
  return options.slice(0, input.limit);
}

/**
 * Shared send routing for web + mobile composers.
 * Chip-only `@Group` opens that group (no fabricated body), including from
 * another group thread. Routines always test-run; with a group chip, open after.
 * Callers should omit the current group from the picker (`currentGroupId`).
 */
export function resolveComposerSendPlan(input: {
  text: string;
  mentions: readonly ComposerMention[];
  hasAttachments: boolean;
}): {
  trimmed: string;
  routineIds: string[];
  rerouteGroupId: string | null;
  rerouteGroupName: string | null;
  mentionPayload: ReturnType<typeof toThreadMentionPayload>;
  shouldSend: boolean;
  shouldOpenGroup: boolean;
  shouldRunRoutines: boolean;
  isNoOp: boolean;
} {
  const parts = partitionComposerMentions(input.mentions);
  const mentionedGroup = parts.groups[0];
  let trimmed = stripMentionKinds(input.text, input.mentions, ["group", "routine", "connector"]);
  trimmed = appendConnectorIntent(trimmed, needsAuthConnectorNames(input.mentions));
  if (!trimmed && parts.connectors.length) {
    trimmed = parts.connectors.map((mention) => `@${mention.name}`).join(" ");
  }
  const routineIds = [...new Set(parts.routines.map((routine) => routine.id))];
  const shouldSend = Boolean(trimmed) || input.hasAttachments;
  const shouldOpenGroup = Boolean(mentionedGroup);
  const shouldRunRoutines = routineIds.length > 0;
  return {
    trimmed,
    routineIds,
    rerouteGroupId: mentionedGroup?.id ?? null,
    rerouteGroupName: mentionedGroup?.name ?? null,
    mentionPayload: toThreadMentionPayload(
      input.mentions.filter((mention) => mention.kind !== "group" && mention.kind !== "routine"),
    ),
    shouldSend,
    shouldOpenGroup,
    shouldRunRoutines,
    isNoOp: !shouldSend && !shouldOpenGroup && !shouldRunRoutines,
  };
}
