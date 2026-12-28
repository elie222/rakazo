import {
  BOT_AVATAR_VALUE_MAX_LENGTH,
  botAvatarFileUrl,
  botAvatarPhoto,
  isAttachmentImageMimeType,
} from "@rakazo/contracts";
import { cancelResponseBody, deadlineSignal, readResponseWithin, withAbort } from "@rakazo/core";
import { miniImageMaxBytes } from "./protocol.js";
import type { createMiniRpc } from "./rpc.js";
import { scopedRequest } from "./rpc.js";

type Server = { origin: string; fetch: Parameters<typeof createMiniRpc>[1] };
type Identity = { spaceId: string; userId: string };

// Check the file signature too. Uploaded SVG must never reach the native SVG decoder.
function raster(data: string) {
  const offset = data.indexOf(",") + 1;
  if (data.length - offset < 24 || (data.length - offset) % 4) return;
  const header = Buffer.from(data.slice(offset, offset + 16), "base64").toString("latin1");
  switch (data.slice(5, data.indexOf(";"))) {
    case "image/png":
      return header.startsWith("\x89PNG\r\n\x1a\n") ? data : undefined;
    case "image/jpeg":
      return header.startsWith("\xff\xd8\xff") ? data : undefined;
    case "image/webp":
      return header.startsWith("RIFF") && header.endsWith("WEBP") ? data : undefined;
    case "image/gif":
      return /^GIF8[79]a/.test(header) ? data : undefined;
  }
}

export function avatarSource(color: string, spaceId: string, botId: string) {
  const source = botAvatarPhoto(color);
  if (!source) return { color: color?.length <= 128 ? color : "" };
  if (source.startsWith("data:")) return { color: "", photo: raster(source) };
  const version = source.slice(-32);
  return {
    color: "",
    version: botAvatarFileUrl(spaceId, botId, version) === source ? version : undefined,
  };
}

export async function loadPhoto(
  options: Server,
  identity: Identity,
  botId: string,
  version: string,
  lifetime: AbortSignal,
) {
  const path = botAvatarFileUrl(identity.spaceId, botId, version);
  if (!path) return;
  const photo = await loadRaster(
    options,
    identity,
    new URL(path, options.origin),
    Math.floor((BOT_AVATAR_VALUE_MAX_LENGTH * 3) / 4),
    lifetime,
  );
  return photo && photo.length <= BOT_AVATAR_VALUE_MAX_LENGTH ? photo : undefined;
}

export function loadMessageImage(
  options: Server,
  identity: Identity,
  botId: string,
  artifactId: string,
  lifetime: AbortSignal,
) {
  const address = new URL(`/api/artifacts/${encodeURIComponent(artifactId)}`, options.origin);
  address.searchParams.set("botId", botId);
  return loadRaster(options, identity, address, miniImageMaxBytes, lifetime);
}

async function loadRaster(
  options: Server,
  identity: Identity,
  address: URL,
  maxBytes: number,
  lifetime: AbortSignal,
) {
  const signal = deadlineSignal(5000, lifetime);
  try {
    const init = await scopedRequest(address.origin, identity.spaceId, identity.userId);
    signal.throwIfAborted();
    const response = await withAbort(options.fetch(address.href, { ...init, signal }), signal);
    const mime = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    if (
      !response.ok ||
      response.redirected ||
      (response.url && response.url !== address.href) ||
      !isAttachmentImageMimeType(mime)
    ) {
      cancelResponseBody(response);
      return;
    }
    const bytes = await readResponseWithin(response, {
      maxBytes,
      tooLargeMessage: "Menu bar photo is too large",
      signal,
    });
    const declared = response.headers.get("content-length");
    if (
      declared &&
      !response.headers.has("content-encoding") &&
      Number(declared) !== bytes.byteLength
    )
      return;
    return raster(`data:${mime};base64,${Buffer.from(bytes).toString("base64")}`);
  } catch {
    // Keep the avatar silhouette or let the user open the attachment in the main window.
    return;
  }
}
