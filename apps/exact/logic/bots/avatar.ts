import {
  BotAvatarSetSchema,
  canCreateAvatarDesigner,
  isBotAvatarValue,
  resolveBotAvatarSet,
} from "@rakazo/contracts";
import {
  avatarEyeRects,
  avatarIdentitySeed,
  avatarPackSamples,
  BOT_COLOR_LIST,
  botEyeTone,
  botLookWithColor,
  botLookWithShape,
  illustratedAvatar,
  LOGO_AVATAR_BODY_Y,
  LOGO_AVATAR_EYES,
  LOGO_AVATAR_VIEWBOX,
  LOGO_BODY_PATH,
  logoAvatarEyeInk,
  ORGANIC_AVATAR_EYES,
  ORGANIC_AVATAR_VIEWBOX,
  organicAvatarEyeTilt,
  organicAvatarPath,
  parseBotAvatarValue,
  resolvePersonaColorDef,
  SHIPPED_BOT_AVATAR_EYES,
  SHIPPED_BOT_AVATAR_SHAPE_KEYS,
  SHIPPED_BOT_AVATAR_SHAPE_NAMES,
  SHIPPED_BOT_AVATAR_VIEWBOX,
  seededLogoAvatarColor,
  shippedBotAvatarShapePath,
  wardrobeChoices,
} from "@rakazo/core/avatar-art";
import { newClientId } from "@rakazo/core/call-client";
import { avatarMessage } from "@rakazo/i18n/avatar-messages";
import { avatarSetRequest } from "@rakazo/i18n/avatar-set-request";
import type { Result, Sources } from "../../app.contract.d.ts";
import { KEPT, reply, rpc, serverBase } from "../api/client.ts";
import { keepNewBotDraft } from "../thread/drafts.ts";
import { avatarRequest } from "./avatar-request.prompt.ts";

type BotAvatar = Result<"newBotLook">["avatar"];

/** The same still avatar in a bot's profile, chats and groups. */
export function botAvatar(id: string, value: string, avatarSet?: string): BotAvatar {
  const parsed = parseBotAvatarValue(value);
  if (avatarSet === "rakazo" && parsed.kind !== "shape" && parsed.kind !== "image") {
    const color = resolvePersonaColorDef(
      id,
      parsed.kind === "color" ? parsed.color : seededLogoAvatarColor(id),
    ).hex;
    return {
      path: LOGO_BODY_PATH,
      frame: LOGO_AVATAR_VIEWBOX,
      eyes: avatarEyeRects(LOGO_AVATAR_EYES),
      color,
      eye: logoAvatarEyeInk(color),
      photo: "",
      photoUrl: "",
      tilt: 0,
      offset: LOGO_AVATAR_BODY_Y,
    };
  }
  const color = resolvePersonaColorDef(
    id,
    parsed.kind === "color" || parsed.kind === "shape" ? parsed.color : undefined,
  ).hex;
  const eye = botEyeTone(color);
  if (parsed.kind === "shape") {
    return {
      path: shippedBotAvatarShapePath(parsed.shapeIndex),
      frame: SHIPPED_BOT_AVATAR_VIEWBOX,
      eyes: avatarEyeRects(SHIPPED_BOT_AVATAR_EYES),
      color,
      eye,
      photo: "",
      photoUrl: "",
      tilt: 0,
      offset: 0,
    };
  }
  const seed = avatarIdentitySeed(id);
  const portrait = illustratedAvatar(avatarSet, value, id);
  return {
    path: organicAvatarPath(seed),
    frame: ORGANIC_AVATAR_VIEWBOX,
    eyes: avatarEyeRects(ORGANIC_AVATAR_EYES),
    color,
    eye,
    photo: portrait
      ? `data:image/svg+xml,${encodeURIComponent(portrait)}`
      : parsed.kind === "image" &&
          !parsed.imageUrl.startsWith("/") &&
          isBotAvatarValue(parsed.imageUrl)
        ? parsed.imageUrl
        : "",
    photoUrl: parsed.kind === "image" && parsed.imageUrl.startsWith("/") ? parsed.imageUrl : "",
    tilt: organicAvatarEyeTilt(seed),
    offset: 0,
  };
}

export const NO_AVATAR: BotAvatar = {
  frame: "",
  eyes: [],
  path: "",
  color: "",
  eye: "page",
  photo: "",
  photoUrl: "",
  tilt: 0,
  offset: 0,
};

function avatarValue(color: string, shape: number, original = ""): string {
  if (shape < 0 && parseBotAvatarValue(original).kind === "color")
    return botLookWithColor(original, color);
  return shape < 0 ? color : botLookWithShape(color, shape);
}

export const avatarSources: Pick<
  Sources,
  | "avatarPacks"
  | "botAppearanceChoices"
  | "botAppearancePreview"
  | "botAvatarRequest"
  | "createAvatarDesigner"
  | "saveBotAppearance"
> = {
  avatarPacks: () =>
    BotAvatarSetSchema.options.map((key) => {
      const sample = avatarPackSamples[0]!;
      return {
        key,
        label: avatarMessage(key).message,
        avatar: botAvatar(sample.identity, sample.color, key),
      };
    }),
  botAppearanceChoices: ([id, value, avatarSet]) => {
    const selected = botAvatar(id, value, avatarSet);
    const parsed = parseBotAvatarValue(value);
    const colors = BOT_COLOR_LIST.map(({ id, name, hex }) => ({ id, title: name, value: hex }));
    if (!colors.some(({ value }) => value === selected.color)) {
      colors.unshift({ id: "custom", title: "Current color", value: selected.color });
    }
    return {
      color: selected.color,
      avatarSet: resolveBotAvatarSet(avatarSet),
      shape: parsed.kind === "shape" ? parsed.shapeIndex : -1,
      hasPhoto: parsed.kind === "image",
      colors,
    };
  },
  botAppearancePreview: ([id, color, shape, avatarSet, original]) => ({
    avatar: botAvatar(id, avatarValue(color, shape, original), avatarSet),
    wardrobe: wardrobeChoices(
      resolveBotAvatarSet(avatarSet),
      avatarValue(color, shape, original),
      id,
    ).map(({ key, items }) => ({
      key,
      label: avatarMessage(key).message,
      selected: items.find((item) => item.selected)?.value ?? "",
      choices: items.map((item) => ({
        key: item.item,
        value: item.value,
        art: `data:image/svg+xml,${encodeURIComponent(item.art)}`,
        label: avatarMessage(item.item, key).message,
      })),
    })),
    shapes: [
      {
        index: -1,
        title: "Automatic shape",
        avatar: botAvatar(id, avatarValue(color, -1, original), avatarSet),
      },
      ...SHIPPED_BOT_AVATAR_SHAPE_KEYS.map((key, index) => ({
        index,
        title: SHIPPED_BOT_AVATAR_SHAPE_NAMES[key],
        avatar: botAvatar(id, avatarValue(color, index)),
      })),
    ],
  }),
  botAvatarRequest: async ([spaceId, designer], store) => {
    const generation = await rpc(store, "botAvatars/generation", undefined, {
      space: spaceId || undefined,
    });
    return (designer ? canCreateAvatarDesigner(generation) : generation.available)
      ? avatarRequest
      : "";
  },
  createAvatarDesigner: async ([space, retryId, retryKey], store, storage) => {
    let requestId = retryKey;
    let id = "";
    const { error } = await reply(async () => {
      const base = serverBase(store);
      const token = store.get(KEPT.token);
      if (!space || !token) return;
      requestId ||= newClientId();
      const createdId =
        retryId ||
        (await rpc(store, "botAvatars/createDesigner", { requestId }, { base, token, space })).id;
      const isCurrent = () => store.get(KEPT.token) === token && serverBase(store) === base;
      if (!isCurrent()) return;
      id = createdId;
      await keepNewBotDraft(storage, id, avatarSetRequest.message, isCurrent);
    });
    return { id, requestId, error };
  },
  saveBotAppearance: (
    [
      id,
      spaceId,
      expectedColor,
      expectedSet,
      color,
      shape,
      changedSet,
      followDefault,
      photo,
      wardrobe,
    ],
    store,
  ) =>
    reply(async () => {
      await rpc(
        store,
        "bots/update",
        {
          botId: id,
          expectedColor,
          expectedAvatarSet: BotAvatarSetSchema.safeParse(expectedSet).data,
          avatarSet: BotAvatarSetSchema.safeParse(changedSet).data,
          followDefaultAvatarSet: followDefault || undefined,
          color: photo || avatarValue(color, shape, wardrobe || expectedColor),
        },
        { space: spaceId || undefined },
      );
    }),
};
