import {
  BOT_AVATAR_VALUE_MAX_LENGTH,
  isBotAvatarFileUrl,
  isBotAvatarValue,
} from "@rakazo/contracts";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { KEPT, rethrowBake, serverBase, serverRequest } from "../api/client.ts";
import { toBase64 } from "../thread/attachments.ts";

const MAX_PHOTO_BYTES = Math.floor((BOT_AVATAR_VALUE_MAX_LENGTH * 3) / 4);
const PHOTO_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type BotAvatar = Chat["avatar"];

let photoSession: { base: string; token: string; reads: Map<string, Promise<string>> } | undefined;

export function forgetAvatarPhotos() {
  photoSession = undefined;
}

async function readPhoto(
  store: Store,
  photo: string,
  scope: { base: string; token: string },
): Promise<string> {
  try {
    const response = await serverRequest(
      store,
      photo,
      { method: "GET" },
      { ...scope, space: null, maxResponseBytes: MAX_PHOTO_BYTES },
    );
    const type = response.headers.get("content-type") ?? "";
    if (!response.ok || !PHOTO_TYPES.has(type)) return "";
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (
      photoSession !== scope ||
      scope.base !== serverBase(store) ||
      scope.token !== store.get(KEPT.token)
    )
      return "";
    const src = `data:${type};base64,${toBase64(bytes)}`;
    return isBotAvatarValue(src) ? src : "";
  } catch (error) {
    rethrowBake(error);
    return "";
  }
}

function avatarPhoto(store: Store, photo: string): Promise<string> {
  if (photo.startsWith("data:image/") && isBotAvatarValue(photo)) return Promise.resolve(photo);
  const token = store.get(KEPT.token);
  if (!token || !isBotAvatarFileUrl(photo)) return Promise.resolve("");
  const base = serverBase(store);
  if (photoSession?.base !== base || photoSession.token !== token)
    photoSession = { base, token, reads: new Map() };
  const { reads } = photoSession;
  const kept = reads.get(photo);
  if (kept) return kept;
  const loading = readPhoto(store, photo, photoSession).then(
    (path) => {
      if (!path) reads.delete(photo);
      return path;
    },
    (error: unknown) => {
      reads.delete(photo);
      throw error;
    },
  );
  reads.set(photo, loading);
  return loading;
}

export const avatarPhotoSources: Pick<Sources, "avatarPhoto" | "inboxAvatars"> = {
  avatarPhoto: async ([photo], store) => ({
    src: await avatarPhoto(store, photo),
  }),
  inboxAvatars: async ([inbox], store) => {
    const paths = new Set(
      [
        ...inbox.bots.map((bot) => bot.color),
        ...inbox.chats.flatMap((chat) => [
          chat.avatar.photo,
          ...chat.faces.map((face) => face.avatar.photo),
        ]),
        ...inbox.incomingCalls.map((call) => call.avatar.photo),
      ].filter(isBotAvatarFileUrl),
    );
    if (!paths.size) return inbox;
    const photos = new Map(
      await Promise.all(
        [...paths].map(async (path) => [path, await avatarPhoto(store, path)] as const),
      ),
    );
    const painted = (avatar: BotAvatar): BotAvatar => {
      const src = photos.get(avatar.photo);
      return src ? { ...avatar, photo: src } : avatar;
    };
    const chats = inbox.chats.map(
      (chat): Chat => ({
        ...chat,
        avatar: painted(chat.avatar),
        faces: chat.faces.map((face) => ({ ...face, avatar: painted(face.avatar) })),
      }),
    );
    const byId = new Map(chats.map((chat) => [chat.id, chat]));
    return {
      ...inbox,
      chats,
      groups: inbox.groups.map((group) => ({
        ...group,
        chats: group.chats.map((chat) => byId.get(chat.id) ?? chat),
      })),
      bots: inbox.bots.map((bot) => ({ ...bot, photo: photos.get(bot.color) ?? "" })),
      incomingCalls: inbox.incomingCalls.map((call) => ({ ...call, avatar: painted(call.avatar) })),
    };
  },
};
