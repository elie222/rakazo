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
  reads: Map<string, Promise<string>>;
  unavailable: Set<string>;
};

let photoSession: PhotoSession | undefined;

export function forgetAvatarPhotos() {
  photoSession = undefined;
}

async function readPhoto(
  store: Store,
  storage: Storage,
  photo: string,
  scope: PhotoSession,
): Promise<string | undefined> {
  try {
    const { base, token } = scope;
    const current = () =>
      photoSession === scope && base === serverBase(store) && token === store.get(KEPT.token);
    const response = await serverRequest(
      store,
      photo,
      { method: "GET" },
      { base, token, space: null, maxResponseBytes: MAX_PHOTO_BYTES },
    );
    if (!current()) return undefined;
    if (!response.ok) return response.status === 404 || response.status === 410 ? "" : undefined;
    const extension = PHOTO_EXTENSIONS.get(response.headers.get("content-type") ?? "");
    if (!extension) return "";
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (!current()) return undefined;
    if (!bytes.length) return "";
    const name = `${scope.cacheKey}-${photo.slice(-32)}.${extension}`;
    const path = await keepMadeBytes(storage, "bot-avatars", name, async () => bytes);
    return current() ? path || undefined : undefined;
  } catch (error) {
    rethrowBake(error);
    return undefined;
  }
}

function avatarPhoto(store: Store, storage: Storage, photo: string): Promise<string> {
  if (photo.startsWith("data:image/") && isBotAvatarValue(photo)) return Promise.resolve(photo);
  const token = store.get(KEPT.token);
  if (!token || !isBotAvatarFileUrl(photo)) return Promise.resolve("");
  const base = serverBase(store);
  if (photoSession?.base !== base || photoSession.token !== token)
    photoSession = {
      base,
      token,
      cacheKey: crypto.randomUUID(),
      reads: new Map(),
      unavailable: new Set(),
    };
  const { reads, unavailable } = photoSession;
  const kept = reads.get(photo);
  if (kept) return kept;
  const loading = readPhoto(store, storage, photo, photoSession).then(
    (path) => {
      if (path === undefined) reads.delete(photo);
      else if (path === "") unavailable.add(photo);
      return path ?? "";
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
  avatarPhoto: async ([photo], store, storage) => ({
    src: await avatarPhoto(store, storage, photo),
  }),
  inboxAvatars: async ([inbox, sessionEpoch], store, storage) => {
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
    // A version that reappears after being removed should be read again.
    const currentSession = photoSession;
    if (currentSession) {
      for (const path of currentSession.unavailable) {
        if (paths.has(path)) continue;
        currentSession.unavailable.delete(path);
        currentSession.reads.delete(path);
      }
    }
    if (!paths.size) return { sessionEpoch, inbox };
    const photos = new Map(
      await Promise.all(
        [...paths].map(async (path) => [path, await avatarPhoto(store, storage, path)] as const),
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
