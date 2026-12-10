import { chatSnoozed, isRunWorking, plainTextFromMarkdown, truncatePlainText } from "@rakazo/core";
import type { WidgetAvatar } from "./widget-avatar";
import { widgetAvatar } from "./widget-avatar";

/** The App Group key ios-widgets/BotsSnapshot.swift reads and the notifications module writes. */
export const WIDGET_SNAPSHOT_KEY = "rakazo.widget_snapshot";
/** Every bot a widget can be set to show; each widget draws only its few. */
export const MAX_WIDGET_BOTS = 40;
/** Photos written for the widgets; bots past this draw as a circle of their colour. */
export const MAX_WIDGET_IMAGES = 12;
const MAX_NAME_LENGTH = 60;
const MAX_ACTIVITY_LENGTH = 40;
export const MAX_PREVIEW_LENGTH = 140;

type WidgetBotState = "waiting" | "working" | "idle";

/**
 * Whether message text may reach the widgets, from the app's notification setting for previews:
 * never, only while the phone is unlocked, or always.
 */
export type WidgetPreviews = "never" | "unlocked" | "always";

type WidgetBot = {
  id: string;
  spaceId: string;
  name: string;
  state: WidgetBotState;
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
  /** Bots waiting on the user, including those past the list. */
  waiting: number;
  /** Bot body outlines by key, shared by the bots that wear them. */
  paths: Record<string, string>;
  /** Waiting first, then working, each newest first, for the "automatic" choice. */
  bots: WidgetBot[];
};

type SnapshotBot = {
  id: string;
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

const ORDER: Record<WidgetBotState, number> = { waiting: 0, working: 1, idle: 2 };

/** The bot's latest message when it wrote it, as one short plain line; never the user's text. */
function widgetPreview(bot: Pick<SnapshotBot, "preview" | "previewFromBot">) {
  if (!bot.previewFromBot || !bot.preview) return undefined;
  const plain = plainTextFromMarkdown(bot.preview).replace(/\s+/g, " ").trim();
  if (!plain) return undefined;
  return plain.length > MAX_PREVIEW_LENGTH
    ? `${truncatePlainText(plain, MAX_PREVIEW_LENGTH - 1).trimEnd()}…`
    : plain;
}

/**
 * The bots for the widgets, with the photos to write beside them. A snoozed or archived bot is
 * left out, and message text only when previews are allowed.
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
}): { snapshot: WidgetSnapshot; images: Map<string, string> } {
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
        ORDER[a.state] - ORDER[b.state] ||
        Date.parse(b.bot.updatedAt) - Date.parse(a.bot.updatedAt) ||
        0,
    );
  const paths = new Map<string, string>();
  const images = new Map<string, string>();
  const bots = listed.slice(0, MAX_WIDGET_BOTS).map(({ bot, spaceId, state }): WidgetBot => {
    const activity =
      state === "idle" ? undefined : input.labels[state].slice(0, MAX_ACTIVITY_LENGTH);
    const preview = input.previews === "never" ? undefined : widgetPreview(bot);
    return {
      id: bot.id,
      spaceId,
      name: bot.name.trim().slice(0, MAX_NAME_LENGTH),
      state,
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
      labels: input.labels,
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
