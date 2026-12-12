import { avatarEyeRects, botPortrait, textHash } from "@rakazo/core";
import type { PathCommand } from "./unit-path";
import { absolutePath, ellipsePath, roundedRectPath, unitPath } from "./unit-path";

/**
 * A bot's portrait as the widget extension draws it. Drawn bodies are unit-square paths held once
 * in the snapshot's `paths` (bots often share a shape); a photo is a small file the app writes
 * into the App Group; anything else is a circle of the bot's colour. `color` tints the ring.
 */
export type WidgetAvatar =
  | { kind: "art"; color: string; fill: string; body: string; eyes: string; eyeInk: string }
  | { kind: "image"; color: string; file: string }
  | { kind: "plain"; color: string };

/** Only a photo the app already holds becomes a file; a server file URL would need the network. */
const DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|gif);base64,/;

type CachedPortrait =
  | { kind: "image"; color: string; imageUrl: string }
  | {
      kind: "art";
      color: string;
      fill: string;
      body: string;
      eyes: string;
      eyeInk: string;
    }
  | { kind: "plain"; color: string };

const imageFiles = new Map<string, string>();
const portraits = new Map<string, CachedPortrait>();
const drawings = new Map<string, { body: string; eyes: string } | null>();

/** A name that changes with the picture, so a replaced photo is a new file. */
function imageFile(dataUrl: string): string {
  let file = imageFiles.get(dataUrl);
  if (!file) {
    // Two independent 53-bit hashes plus length avoid collisions across replaced bot photos.
    file = `${textHash(dataUrl).toString(36)}-${textHash(`2:${dataUrl}`).toString(36)}-${dataUrl.length.toString(36)}.jpg`;
    if (imageFiles.size > 64) imageFiles.clear();
    imageFiles.set(dataUrl, file);
  }
  return file;
}

function resolvePortrait(bot: {
  id: string;
  color: string;
  avatarSet?: string | null;
}): CachedPortrait {
  const portraitKey = `${bot.id}\0${bot.color}\0${bot.avatarSet ?? ""}`;
  const cached = portraits.get(portraitKey);
  if (cached) return cached;
  const portrait = botPortrait(bot);
  let resolved: CachedPortrait;
  if (portrait.kind === "image") {
    resolved = { kind: "image", color: portrait.color, imageUrl: portrait.imageUrl };
  } else {
    const drawingKey = `${portrait.kind} ${portrait.eyeTilt} ${portrait.body}`;
    let drawing = drawings.get(drawingKey);
    if (drawing === undefined) {
      drawing = drawPortrait(portrait);
      if (drawings.size > 128) drawings.clear();
      drawings.set(drawingKey, drawing);
    }
    resolved = drawing
      ? {
          kind: "art",
          color: portrait.color,
          fill: portrait.fill,
          body: drawing.body,
          eyes: drawing.eyes,
          eyeInk: portrait.eyeInk,
        }
      : { kind: "plain", color: portrait.color };
  }
  if (portraits.size > 128) portraits.clear();
  portraits.set(portraitKey, resolved);
  return resolved;
}

/**
 * The bot's widget portrait, from the same rules as its notification portrait. `paths` collects
 * each body once under a short key; `images` collects each photo to write, when `allowImage`.
 */
export function widgetAvatar(
  bot: { id: string; color: string; avatarSet?: string | null },
  paths: Map<string, string>,
  images: Map<string, string>,
  allowImage: boolean,
): WidgetAvatar {
  const resolved = resolvePortrait(bot);
  if (resolved.kind === "image") {
    if (!allowImage || !DATA_IMAGE.test(resolved.imageUrl)) {
      return { kind: "plain", color: resolved.color };
    }
    const file = imageFile(resolved.imageUrl);
    images.set(file, resolved.imageUrl);
    return { kind: "image", color: resolved.color, file };
  }
  if (resolved.kind === "plain") return resolved;
  let key = [...paths].find(([, path]) => path === resolved.body)?.[0];
  if (!key) {
    key = `p${paths.size}`;
    paths.set(key, resolved.body);
  }
  return {
    kind: "art",
    color: resolved.color,
    fill: resolved.fill,
    body: key,
    eyes: resolved.eyes,
    eyeInk: resolved.eyeInk,
  };
}

function drawPortrait(
  portrait: Exclude<ReturnType<typeof botPortrait>, { kind: "image" }>,
): { body: string; eyes: string } | null {
  const body = absolutePath(portrait.body);
  if (!body) return null;
  const { eyes } = portrait;
  const eyeCommands: PathCommand[] =
    portrait.eyeShape === "oval"
      ? [eyes.leftCx, eyes.rightCx].flatMap((cx) =>
          ellipsePath(cx, eyes.cy, eyes.width / 2, eyes.height / 2),
        )
      : avatarEyeRects(eyes).flatMap(({ x, y, width, height, rx }) =>
          roundedRectPath(x, y, width, height, rx),
        );
  return {
    body: unitPath(body, portrait.viewBox, { offsetY: portrait.offsetY }),
    eyes: unitPath(eyeCommands, portrait.viewBox, {
      offsetY: portrait.offsetY,
      tilt: portrait.eyeTilt,
    }),
  };
}
