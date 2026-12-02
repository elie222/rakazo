import type { AccountItem, SpaceSetting } from "@rakazo/contracts";
import { spaceInvitee } from "@rakazo/core/organizations";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { KEPT, Refusal, reply, rethrowBake, rpc } from "../api/client.ts";
import { initial } from "../common/initial.ts";

type InviteSent = Result<"inviteToSpace">;
type SpaceGone = Result<"leaveSpace">;

const SETTING_LABELS: Record<SpaceSetting, string> = {
  models: "Models",
  voice: "Voice",
  confirmations: "Approvals",
  credentials: "Vault",
};
const SETTINGS = Object.keys(SETTING_LABELS) as SpaceSetting[];

const itemKey = (item: Pick<AccountItem, "kind" | "id">) => `${item.kind}:${item.id}`;

async function invited(
  work: () => Promise<{ url: string; emailed: boolean }>,
): Promise<InviteSent> {
  let sent = { url: "", emailed: false };
  const { error } = await reply(async () => {
    sent = await work();
  });
  return { error, ...sent };
}

/**
 * The server moves this person to another Space. This device follows when it was showing the one
 * gone, and answers where it landed, or "" when it stayed.
 */
export async function gone(
  store: Store,
  shown: boolean,
  work: () => Promise<{ activeSpaceId: string }>,
): Promise<SpaceGone> {
  let moved = "";
  const { error } = await reply(async () => {
    const landed = (await work()).activeSpaceId;
    if (!shown) return;
    store.set(KEPT.space, landed);
    moved = landed;
  });
  return { error, spaceId: moved };
}

export const spaceSources: Pick<
  Sources,
  | "spaceDetail"
  | "renameSpace"
  | "setSpaceOverride"
  | "inviteToSpace"
  | "spaceInviteLink"
  | "cancelSpaceInvites"
  | "addSpaceMember"
  | "removeSpaceMember"
  | "leaveSpace"
  | "deleteSpace"
  | "createSpace"
  | "chooseSpaceItems"
> = {
  spaceDetail: async ([spaceId], store) => {
    const empty: Result<"spaceDetail"> = {
      id: "",
      name: "",
      canRename: false,
      canDelete: false,
      botCount: 0,
      canManage: false,
      openInvites: 0,
      members: [],
      addable: [],
      overrides: [],
      overridesKnown: false,
      settings: SETTINGS.map((id) => ({ id, label: SETTING_LABELS[id] })),
    };
    if (!spaceId) return empty;
    const overrides = rpc(store, "spaceSettings/overrides", undefined, { space: spaceId }).then(
      (list) => list.filter((setting) => SETTINGS.includes(setting)),
      (error: unknown) => {
        rethrowBake(error);
        return null;
      },
    );
    const [navigation, members, customized] = await Promise.all([
      rpc(store, "spaces/list", {}),
      rpc(store, "spaces/members/list", { spaceId }),
      overrides,
    ]);
    const space = navigation.spaces.find((candidate) => candidate.id === spaceId);
    return {
      ...empty,
      id: spaceId,
      name: space?.name ?? members.spaceName,
      canRename: space?.canRename === true,
      canDelete: space?.canDelete === true,
      botCount: space?.botCount ?? 0,
      canManage: members.canManage,
      openInvites: members.openInvites ?? 0,
      members: members.members.map((member) => ({
        id: member.userId,
        name: member.name || member.email,
        email: member.email,
        initial: initial(member.name || member.email),
        owner: member.role === "owner",
        guest: member.guest === true,
      })),
      addable: (members.addable ?? []).map((person) => ({
        id: person.userId,
        name: person.name || person.email,
      })),
      overrides: customized ?? [],
      overridesKnown: customized !== null,
    };
  },

  renameSpace: ([spaceId, name], store) =>
    reply(async () => {
      await rpc(store, "spaces/rename", { spaceId, name: name.trim() });
    }),

  setSpaceOverride: ([spaceId, setting, enabled], store) =>
    reply(async () => {
      const known = SETTINGS.find((candidate) => candidate === setting);
      if (!known) throw new Refusal("Something went wrong. Try again.");
      await rpc(
        store,
        "spaceSettings/setOverride",
        { setting: known, enabled },
        { space: spaceId },
      );
    }),

  // Someone in the organization joins at once, someone already here needs nothing, and anyone
  // else gets an email with a link to this Space alone.
  inviteToSpace: ([spaceId, email], store) =>
    invited(async () => {
      const members = await rpc(store, "spaces/members/list", { spaceId });
      const invitee = spaceInvitee(members, email);
      if (!invitee) throw new Refusal("Enter an email address.");
      if (invitee.kind === "addable")
        await rpc(store, "spaces/members/add", { spaceId, userId: invitee.userId });
      if (invitee.kind !== "outside") return { url: "", emailed: false };
      const link = await rpc(store, "spaces/invites/create", { spaceId, email: email.trim() });
      return { url: link.url, emailed: link.emailed === true };
    }),

  spaceInviteLink: ([spaceId], store) =>
    invited(async () => {
      const link = await rpc(store, "spaces/invites/create", { spaceId });
      return { url: link.url, emailed: false };
    }),

  cancelSpaceInvites: ([spaceId], store) =>
    reply(async () => {
      await rpc(store, "spaces/invites/cancel", { spaceId });
    }),

  addSpaceMember: ([spaceId, userId], store) =>
    reply(async () => {
      await rpc(store, "spaces/members/add", { spaceId, userId });
    }),

  removeSpaceMember: ([spaceId, userId], store) =>
    reply(async () => {
      await rpc(store, "spaces/members/remove", { spaceId, userId });
    }),

  leaveSpace: ([spaceId, shownSpaceId], store) =>
    gone(store, spaceId === shownSpaceId, () => rpc(store, "spaces/members/leave", { spaceId })),

  deleteSpace: ([spaceId, shownSpaceId], store) =>
    gone(store, spaceId === shownSpaceId, () => rpc(store, "spaces/remove", { spaceId })),

  // What the person already shares with every Space starts chosen, as the other clients offer it.
  createSpace: async ([name], store) => {
    let made: Result<"createSpace"> = { error: "", id: "", items: [] };
    const { error } = await reply(async () => {
      const space = await rpc(store, "spaces/create", { name: name.trim() });
      const items = await rpc(store, "availability/items", undefined).catch((failure: unknown) => {
        rethrowBake(failure);
        return [];
      });
      made = {
        error: "",
        id: space.id,
        items: items.map((item) => ({
          key: itemKey(item),
          name: item.name,
          chosen: item.availability.allSpaces,
        })),
      };
    });
    return { ...made, error };
  },

  chooseSpaceItems: ([spaceId, keys], store) =>
    reply(async () => {
      const items = await rpc(store, "availability/items", undefined);
      await rpc(store, "availability/chooseForSpace", {
        spaceId,
        items: items
          .filter((item) => keys.includes(itemKey(item)))
          .map(({ kind, id }) => ({ kind, id })),
      });
    }),
};
