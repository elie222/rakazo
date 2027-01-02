import { isBotAvatarValue } from "@rakazo/contracts";

/** Where a member's avatar sits inside a group avatar, along each axis. */
export type GroupAvatarSlot = { x: "start" | "center" | "end"; y: "start" | "end" };

const TOP = { x: "center", y: "start" } as const;
const TOP_START = { x: "start", y: "start" } as const;
const BOTTOM_START = { x: "start", y: "end" } as const;
const BOTTOM_END = { x: "end", y: "end" } as const;

/**
 * How a group's members share one avatar: two on a diagonal, three in a triangle, and past
 * three the first two beside a count of the rest, which takes the bottom end corner. `scale` is
 * each shown member's size as a share of the whole.
 */
export function groupAvatarLayout<Member>(members: readonly Member[]): {
  scale: number;
  shown: { member: Member; slot: GroupAvatarSlot }[];
  more: number;
} {
  const [first, second, third] = members;
  if (first === undefined) return { scale: 1, shown: [], more: 0 };
  if (second === undefined)
    return { scale: 1, shown: [{ member: first, slot: TOP_START }], more: 0 };
  if (members.length === 2)
    return {
      scale: 0.65,
      shown: [
        { member: first, slot: TOP_START },
        { member: second, slot: BOTTOM_END },
      ],
      more: 0,
    };
  const shown = [
    { member: first, slot: TOP },
    { member: second, slot: BOTTOM_START },
  ];
  return members.length === 3 && third !== undefined
    ? { scale: 0.54, shown: [...shown, { member: third, slot: BOTTOM_END }], more: 0 }
    : { scale: 0.54, shown, more: members.length - 2 };
}

/**
 * Resolve a group chat's avatar: use a validated custom avatar value (same format and size
 * rules as bot avatars) when set, otherwise fall back to the member-collage layout.
 */
export function resolveGroupAvatar<Member>(
  avatar: string | null | undefined,
  members: readonly Member[],
):
  | { kind: "custom"; value: string }
  | { kind: "members"; layout: ReturnType<typeof groupAvatarLayout<Member>> } {
  const trimmed = avatar?.trim();
  if (trimmed && isBotAvatarValue(trimmed)) {
    return { kind: "custom", value: trimmed };
  }
  return { kind: "members", layout: groupAvatarLayout(members) };
}
