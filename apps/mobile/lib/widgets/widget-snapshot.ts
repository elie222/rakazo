import { chatSnoozed, isRunWorking, sanitizeUtf16ForJson, truncatePlainText } from "@rakazo/core";
import type { WidgetAvatar } from "./widget-avatar";
import { widgetAvatar } from "./widget-avatar";

/**
 * The bots a widget can be set to show, by activity; each widget draws only its few. Bots a widget
 * or the control was set to show stay on top of these, up to as many again.
 */
export const MAX_WIDGET_BOTS = 40;
/** Photos written for the widgets; bots past this draw as a circle of their colour. */
export const MAX_WIDGET_IMAGES = 12;
const MAX_NAME_LENGTH = 60;
const MAX_ACTIVITY_LENGTH = 40;
export const MAX_PREVIEW_LENGTH = 140;

/** Needs the user first, then working, then the rest: the order the widgets list bots in. */
const STATES = ["waiting", "working", "idle"] as const;
type WidgetBotState = (typeof STATES)[number];

/**
 * How a bot's push marks it while the app is closed (RakazoWidgetSnapshot.swift applies these
 * from the snapshot, so the rules live here only). Keyed by the push's kind, or `<kind>:run`
 * for a push that names its run, which is tried first. A push neither names, such as a teammate's
 * message, only marks the chat unread.
 */
const PUSH_STATES: Record<string, WidgetBotState> = {
  help: "waiting",
  takeover: "waiting",
  failure: "idle",
  // Only a finished run settles the bot; a chat message does not answer what it waits on.
  "completion:run": "idle",
};

/**
 * Whether message text may reach the widgets, from the app's notification setting for previews:
 * never, only while the phone is unlocked, or always.
 */
export type WidgetPreviews = "never" | "unlocked" | "always";

type WidgetBot = {
  id: string;
  spaceId: string;
  /** The chat the inbox row opens, so a push for another of the bot's chats marks nothing. */
  threadId?: string;
  name: string;
  state: WidgetBotState;
  /** False when the inbox never flags this bot as waiting (non-logo avatars). */
  canWait?: boolean;
  unread: boolean;
  /** What the bot is doing, as the inbox row says it. */
  activity?: string;
  /** The bot's own latest message as plain text. */
  preview?: string;
  updatedAt: string;
  avatar: WidgetAvatar;
};

/** What the Home Screen and Lock Screen widgets draw. */
export type WidgetSnapshot = {
  version: 2;
  /** With the user, so a widget never shows the account the app has since left. */
  apiBase: string;
  userId: string;
  updatedAt: string;
  previews: WidgetPreviews;
  /** The inbox's words for each state, for a push to mark a bot while the app is closed. */
  labels: { working: string; waiting: string };
  /** The order and push rules above, for the push to apply as the app does. */
  rules: { order: readonly WidgetBotState[]; push: Record<string, WidgetBotState> };
  /** Bots waiting on the user, including those past the list. */
  waiting: number;
  /** Bot body outlines by key, shared by the bots that wear them. */
  paths: Record<string, string>;
  /** Waiting first, then working, each newest first, for the "automatic" choice. */
  bots: WidgetBot[];
};

type SnapshotBot = {
  id: string;
  threadId?: string;
  name: string;
  color: string;
  avatarSet?: string | null;
  status?: string;
  unread?: boolean;
  preview?: string;
  previewFromBot?: boolean;
  updatedAt: string;
  archivedAt?: string | null;
  snoozedUntil?: string | null;
};

/**
 * One line the widgets can draw and Swift's JSON decoder accepts: no control characters or
 * unpaired surrogates (one would fail the whole snapshot), cut between characters.
 */
function widgetText(text: string, max: number): string {
  const line = sanitizeUtf16ForJson(text)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  return line.length > max ? `${truncatePlainText(line, max - 1).trimEnd()}…` : line;
}

/**
 * The bot's latest message when it wrote it, as one short line; never the user's text. The server
 * already made it plain text, so a second pass would strip markup the message showed literally.
 */
function widgetPreview(bot: Pick<SnapshotBot, "preview" | "previewFromBot">) {
  if (!bot.previewFromBot || !bot.preview) return undefined;
  return widgetText(bot.preview, MAX_PREVIEW_LENGTH) || undefined;
}

/**
 * The bots for the widgets, with the photos to write beside them. A snoozed or archived bot is
 * left out, and message text only when previews are allowed. `chosen` are the bots widgets were
 * set to show, kept however far down the list they are.
 */
export function buildWidgetSnapshot<B extends SnapshotBot>(input: {
  apiBase: string;
  userId: string;
  now: Date;
  previews: WidgetPreviews;
  /** The inbox row's own words for a working bot and one waiting on the user. */
  labels: { working: string; waiting: string };
  spaces: readonly { id: string; bots: readonly B[] }[];
  /** The inbox's own test for a bot waiting on the user, such as for an approval. */
  needsYou: (bot: B) => boolean;
  /** Whether a push may promote this bot to waiting, matching the inbox's attention rules. */
  canWait?: (bot: B) => boolean;
  chosen?: ReadonlySet<string>;
}): { snapshot: WidgetSnapshot; images: Map<string, string> } {
  const labels = {
    working: widgetText(input.labels.working, MAX_ACTIVITY_LENGTH),
    waiting: widgetText(input.labels.waiting, MAX_ACTIVITY_LENGTH),
  };
  const listed = input.spaces
    .flatMap((space) =>
      space.bots
        .filter((bot) => !bot.archivedAt && !chatSnoozed(bot, input.now.getTime()))
        .map((bot) => {
          const state: WidgetBotState = input.needsYou(bot)
            ? "waiting"
            : isRunWorking(bot.status)
              ? "working"
              : "idle";
          return { bot, spaceId: space.id, state };
        }),
    )
    .sort(
      (a, b) =>
        STATES.indexOf(a.state) - STATES.indexOf(b.state) ||
        Date.parse(b.bot.updatedAt) - Date.parse(a.bot.updatedAt) ||
        0,
    );
  let kept = 0;
  const shown = listed.filter(
    ({ bot }, index) =>
      index < MAX_WIDGET_BOTS || (input.chosen?.has(bot.id) === true && kept++ < MAX_WIDGET_BOTS),
  );
  const paths = new Map<string, string>();
  const images = new Map<string, string>();
  const bots = shown.map(({ bot, spaceId, state }): WidgetBot => {
    const activity = state === "idle" ? undefined : labels[state];
    const preview = input.previews === "never" ? undefined : widgetPreview(bot);
    const allowWaiting = input.canWait ? input.canWait(bot) : true;
    return {
      id: bot.id,
      spaceId,
      ...(bot.threadId ? { threadId: bot.threadId } : {}),
      name: widgetText(bot.name, MAX_NAME_LENGTH),
      state,
      ...(allowWaiting ? {} : { canWait: false }),
      unread: bot.unread === true,
      ...(activity ? { activity } : {}),
      ...(preview ? { preview } : {}),
      updatedAt: bot.updatedAt,
      avatar: widgetAvatar(bot, paths, images, images.size < MAX_WIDGET_IMAGES),
    };
  });
  return {
    snapshot: {
      version: 2,
      apiBase: input.apiBase,
      userId: input.userId,
      updatedAt: input.now.toISOString(),
      previews: input.previews,
      labels,
      rules: { order: STATES, push: PUSH_STATES },
      waiting: listed.filter(({ state }) => state === "waiting").length,
      paths: Object.fromEntries(paths),
      bots,
    },
    images,
  };
}

/** The snapshot as written, without the time it was taken, so an unchanged inbox is not rewritten. */
export function widgetSnapshotContent(snapshot: WidgetSnapshot): string {
  return JSON.stringify({ ...snapshot, updatedAt: "" });
}
