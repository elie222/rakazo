import {
  BOT_AVATAR_VALUE_MAX_LENGTH,
  isBotAvatarFileUrl,
  isBotAvatarValue,
} from "@rakazo/contracts";
import type { Result, Sources, Storage, Store } from "../../app.contract.d.ts";
import { KEPT, rethrowBake, serverBase, serverRequest } from "../api/client.ts";
import { keepMadeBytes } from "../thread/attachments.ts";

const MAX_PHOTO_BYTES = Math.floor((BOT_AVATAR_VALUE_MAX_LENGTH * 3) / 4);
const PHOTO_EXTENSIONS = new Map([
  ["image/png", "png"],
  ["image/jpeg", "jpg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
]);

type Inbox = Result<"inbox">;
type Chat = Inbox["chats"][number];
type BotAvatar = Chat["avatar"];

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

export const avatarPhotoSources: Pick<
  Sources,
  "avatarPhoto" | "rosterAvatarPhoto" | "inboxAvatars"
> = {
  avatarPhoto: async ([photo], store, storage) => ({
    src: await avatarPhoto(store, storage, photo),
  }),
  rosterAvatarPhoto: async ([url, sessionEpoch], store, storage) => ({
    url,
    sessionEpoch,
    src: await avatarPhoto(store, storage, url),
  }),
  inboxAvatars: ([inbox, files, sessionEpoch]) => {
    const photos = new Map(
      files.flatMap(({ url, src, sessionEpoch: epoch }) =>
        epoch === sessionEpoch && src ? [[url, src] as const] : [],
      ),
    );
    if (!photos.size) return { sessionEpoch, inbox };
    const painted = (avatar: BotAvatar): BotAvatar => {
      const src = photos.get(avatar.photoUrl);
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
      sessionEpoch,
      inbox: {
        ...inbox,
        chats,
        groups: inbox.groups.map((group) => ({
          ...group,
          chats: group.chats.map((chat) => byId.get(chat.id) ?? chat),
        })),
        bots: inbox.bots.map((bot) => ({ ...bot, photo: photos.get(bot.color) ?? "" })),
        incomingCalls: inbox.incomingCalls.map((call) => ({
          ...call,
          avatar: painted(call.avatar),
        })),
      },
    };
  },
};
