import {
  BOT_AVATAR_VALUE_MAX_LENGTH,
  isBotAvatarFileUrl,
  isBotAvatarValue,
} from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rethrowBake, serverBase, serverRequest } from "../api/client.ts";
import { keepMadeBytes, toBase64 } from "../thread/attachments.ts";

const MAX_PHOTO_BYTES = Math.floor((BOT_AVATAR_VALUE_MAX_LENGTH * 3) / 4);
const PHOTO_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

const PREPARED_PHOTOS = "app:/cache/files/avatar-previews";
const PHOTO_MIME_TYPE = "image/png";
const PHOTO_DATA_PREFIX = `data:${PHOTO_MIME_TYPE};base64,`;
const MAX_PREPARED_BYTES =
  3 * Math.floor((BOT_AVATAR_VALUE_MAX_LENGTH - PHOTO_DATA_PREFIX.length) / 4);

type Inbox = Result<"inbox">;

type PhotoSession = {
  base: string;
  token: string;
  cacheKey: string;
  files: Map<string, string>;
};

let photoSession: PhotoSession | undefined;

export function forgetAvatarPhotos() {
  photoSession = undefined;
}

export function renewAvatarPhotoSession(base: string, previous: string, token: string) {
  if (photoSession?.base === base && photoSession.token === previous) photoSession.token = token;
}

async function avatarPhoto(store: Store, storage: Storage, photo: string): Promise<string> {
  if (photo.startsWith("data:image/") && isBotAvatarValue(photo)) return photo;
  const token = store.get(KEPT.token);
  if (!token || !isBotAvatarFileUrl(photo)) return "";
  const base = serverBase(store);
  if (photoSession?.base !== base || photoSession.token !== token)
    photoSession = { base, token, cacheKey: crypto.randomUUID(), files: new Map() };
  const scope = photoSession;
  const kept = scope.files.get(photo);
  if (kept) return kept;
  const current = () =>
    photoSession === scope && base === serverBase(store) && token === store.get(KEPT.token);
  try {
    const response = await serverRequest(
      store,
      photo,
      { method: "GET" },
      { base, token, space: null, maxResponseBytes: MAX_PHOTO_BYTES },
    );
    const extension = PHOTO_EXTENSIONS.get(response.headers.get("content-type") ?? "");
    if (!response.ok || !extension || !current()) return "";
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!current() || !bytes.length) return "";
    const name = `${scope.cacheKey}-${photo.slice(-32)}.${extension}`;
    const path = await keepMadeBytes(storage, "bot-avatars", name, async () => bytes);
    if (!current() || !path) return "";
    scope.files.set(photo, path);
    return path;
  } catch (error) {
    rethrowBake(error);
    return "";
  }
}

export function inboxAvatarUrls({
  bots,
  chats,
  incomingCalls,
}: Pick<Inbox, "bots" | "chats" | "incomingCalls">): string[] {
  return [
    ...new Set(
      [
        ...bots.map((bot) => bot.color),
        ...chats.flatMap((chat) => [
          chat.avatar.photoUrl,
          ...chat.faces.map((face) => face.avatar.photoUrl),
        ]),
        ...incomingCalls.map((call) => call.avatar.photoUrl),
      ].filter(isBotAvatarFileUrl),
    ),
  ];
}

export const prepareBotPhoto: Sources["prepareBotPhoto"] = async ([picked], _store, storage) => {
  let src = "";
  const { error } = await reply(async () => {
    const destination = `${PREPARED_PHOTOS}/${crypto.randomUUID()}.png`;
    await storage.fs.mkdir(PREPARED_PHOTOS);
    try {
      await storage.fs.compressImage(picked, destination, {
        maxDimension: 256,
        maxBytes: MAX_PREPARED_BYTES,
        type: PHOTO_MIME_TYPE,
      });
    } catch (error) {
      rethrowBake(error);
      throw new Refusal("Could not open that image. Choose another photo.");
    }
    try {
      const bytes = new Uint8Array(await storage.fs.readFile(destination));
      src = PHOTO_DATA_PREFIX + toBase64(bytes);
    } finally {
      await bestEffort("remove the prepared avatar photo", storage.fs.rm(destination));
    }
  });
  return { src, error };
};

export const avatarPhotoSources: Pick<Sources, "avatarPhoto" | "rosterAvatarPhoto"> = {
  avatarPhoto: async ([photo], store, storage) => ({
    src: await avatarPhoto(store, storage, photo),
  }),
  rosterAvatarPhoto: async ([url, sessionEpoch], store, storage) => ({
    url,
    sessionEpoch,
    src: await avatarPhoto(store, storage, url),
  }),
};
