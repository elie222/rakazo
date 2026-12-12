import { BotAvatarValueSchema, isBotAvatarFileUrl, parseBotAvatarValue } from "@rakazo/contracts";
import { lightTokens } from "@rakazo/ui-tokens";
import type { AvatarEyes } from "./avatar-shape.js";
import {
  avatarEyeRects,
  avatarIdentitySeed,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
} from "./avatar-shape.js";
import { botEyeInk, resolvePersonaColorDef } from "./bot-avatar-colors.js";
import {
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  shippedBotAvatarShapePath,
} from "./bot-avatar-shapes.js";
import {
  LOGO_AVATAR_BODY_Y,
  LOGO_AVATAR_EYES,
  LOGO_AVATAR_VIEWBOX,
  LOGO_BODY_PATH,
  logoAvatarEyeInk,
} from "./logo-avatar-art.js";
import { logoAvatarTraits } from "./logo-avatar-traits.js";

/**
 * A bot's static portrait: its saved photo, or its drawn body and face. `color` is the bot's
 * resolved colour, which a photo also has for what sits around it.
 */
type BotPortrait =
  | { kind: "image"; imageUrl: string; color: string }
  | {
      kind: "shape" | "logo" | "organic";
      color: string;
      viewBox: string;
      /** The body, which with its eyes sits `offsetY` down the view box. */
      body: string;
      offsetY: number;
      fill: string;
      eyes: AvatarEyes;
      /** Shapes and organic bodies wear rounded bars, the logo body ovals. */
      eyeShape: "bar" | "oval";
      /** Degrees the eyes lean about the view box's origin. */
      eyeTilt: number;
      eyeInk: string;
    };

/** The portrait every static surface draws (notifications, widgets), with chat's identity rules. */
export function botPortrait(bot: {
  id: string;
  color: string;
  avatarSet?: string | null;
}): BotPortrait {
  const fallback = () => resolvePersonaColorDef(bot.id, undefined).hex;
  if (isBotAvatarFileUrl(bot.color)) {
    return { kind: "image", imageUrl: bot.color, color: fallback() };
  }
  const parsed = BotAvatarValueSchema.safeParse(bot.color).success
    ? parseBotAvatarValue(bot.color)
    : null;
  if (parsed?.kind === "image")
    return { kind: "image", imageUrl: parsed.imageUrl, color: fallback() };
  const color = resolvePersonaColorDef(
    bot.id,
    parsed && "color" in parsed ? parsed.color : bot.color,
  ).hex;
  // A static portrait has no page behind cut-out eyes, so the eyes are inked as on a light page.
  if (parsed?.kind === "shape") {
    return {
      kind: "shape",
      color,
      viewBox: SHIPPED_BOT_AVATAR_VIEWBOX,
      body: shippedBotAvatarShapePath(parsed.shapeIndex),
      offsetY: 0,
      fill: color,
      eyes: SHIPPED_BOT_AVATAR_EYES,
      eyeShape: "bar",
      eyeTilt: 0,
      eyeInk: botEyeInk(color, lightTokens),
    };
  }
  if (bot.avatarSet === "rakazo") {
    const fill = logoAvatarTraits(bot.id, color).color;
    return {
      kind: "logo",
      color,
      viewBox: LOGO_AVATAR_VIEWBOX,
      body: LOGO_BODY_PATH,
      offsetY: LOGO_AVATAR_BODY_Y,
      fill,
      eyes: LOGO_AVATAR_EYES,
      eyeShape: "oval",
      eyeTilt: 0,
      eyeInk: logoAvatarEyeInk(fill, lightTokens),
    };
  }
  const seed = avatarIdentitySeed(bot.id);
  return {
    kind: "organic",
    color,
    viewBox: ORGANIC_AVATAR_VIEWBOX,
    body: organicAvatarPath(seed),
    offsetY: 0,
    fill: color,
    eyes: ORGANIC_AVATAR_EYES,
    eyeShape: "bar",
    eyeTilt: organicAvatarEyeTilt(seed),
    eyeInk: botEyeInk(color, lightTokens),
  };
}

/** A static notification portrait, with the same identity, saved photo and silhouette as chat. */
export function notificationAvatarSource(bot: {
  id: string;
  color: string;
  avatarSet?: string | null;
}): string {
  const portrait = botPortrait(bot);
  if (portrait.kind === "image") return portrait.imageUrl;
  let body: string;
  if (portrait.kind === "logo") {
    const { width, height, leftCx, rightCx, cy } = portrait.eyes;
    const eyes = [leftCx, rightCx]
      .map((cx) => `<ellipse cx="${cx}" cy="${cy}" rx="${width / 2}" ry="${height / 2}"/>`)
      .join("");
    body = `<g transform="translate(0 ${portrait.offsetY})"><path d="${portrait.body}" fill="${portrait.fill}"/><g fill="${portrait.eyeInk}">${eyes}</g></g>`;
  } else if (portrait.kind === "organic") {
    body = `<path d="${portrait.body}" fill="${portrait.fill}"/><g transform="rotate(${portrait.eyeTilt})">${barEyes(portrait.eyes, portrait.eyeInk)}</g>`;
  } else {
    body = `<path d="${portrait.body}" fill="${portrait.fill}"/>${barEyes(portrait.eyes, portrait.eyeInk)}`;
  }
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="${portrait.viewBox}">${body}</svg>`)}`;
}

function barEyes(eyes: AvatarEyes, fill: string): string {
  const rects = avatarEyeRects(eyes)
    .map(
      ({ x, y, width, height, rx }) =>
        `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}"/>`,
    )
    .join("");
  return `<g fill="${fill}">${rects}</g>`;
}
