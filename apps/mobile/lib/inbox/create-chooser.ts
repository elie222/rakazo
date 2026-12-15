import type { MenuAction } from "@expo/ui/community/menu";
import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { materialIcons } from "../appearance/material-icons";

export type CreateAction = "bot" | "group" | "section" | "space";

export const createMenuItems = [
  {
    id: "bot",
    label: msg`New bot`,
    sfSymbol: "person.crop.circle.badge.plus",
    materialIcon: "person_add",
  },
  { id: "group", label: msg`New group chat`, sfSymbol: "person.2", materialIcon: "group" },
  {
    id: "section",
    label: msg`New section`,
    sfSymbol: "folder.badge.plus",
    materialIcon: "create_new_folder",
  },
  {
    id: "space",
    label: msg`New private space`,
    sfSymbol: "square.grid.2x2",
    materialIcon: "grid_view",
  },
] as const;

export function createMenuActions(platform: string): MenuAction[] {
  return createMenuItems.map(({ id, label, sfSymbol, materialIcon }) => ({
    id,
    title: i18n._(label),
    image: platform === "ios" ? sfSymbol : materialIcons[materialIcon],
  }));
}

export function isCreateAction(id: string): id is CreateAction {
  return createMenuItems.some((item) => item.id === id);
}

/** A filter does not switch the session. Name the destination when it differs. */
export function creationSpace(
  inbox: { selected?: { value: string }; spaces: readonly { id: string; isDefault: boolean }[] },
  currentId?: string,
) {
  if (!inbox.selected || inbox.spaces.some((space) => space.id === currentId)) return;
  return (inbox.spaces.find((space) => space.isDefault) ?? inbox.spaces[0])?.id;
}
