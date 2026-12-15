import { afterEach, describe, expect, it, vi } from "vitest";
import { resetI18nForTests } from "../i18n/i18n";
import { createMenuActions, creationSpace, isCreateAction } from "./create-chooser";

vi.mock("../appearance/material-icons", () => ({
  materialIcons: { person_add: 101, group: 102, create_new_folder: 104, grid_view: 103 },
}));

afterEach(() => resetI18nForTests());

describe("create menu", () => {
  it("uses SF Symbols on iOS, in the app language", () => {
    resetI18nForTests("de");
    expect(createMenuActions("ios")).toEqual([
      { id: "bot", title: "Neuer Bot", image: "person.crop.circle.badge.plus" },
      { id: "group", title: "Neuer Gruppenchat", image: "person.2" },
      { id: "section", title: "Neuer Abschnitt", image: "folder.badge.plus" },
      { id: "space", title: "Neuer privater Space", image: "square.grid.2x2" },
    ]);
  });

  it("uses Material icon assets on Android in the same order", () => {
    expect(createMenuActions("android").map(({ id, image }) => [id, image])).toEqual([
      ["bot", 101],
      ["group", 102],
      ["section", 104],
      ["space", 103],
    ]);
  });

  it.each(["bot", "group", "section", "space"])("accepts %s", (id) => {
    expect(isCreateAction(id)).toBe(true);
  });

  it.each(["", "other", "Bot", "person_add", "constructor"])("rejects %s", (id) => {
    expect(isCreateAction(id)).toBe(false);
  });
});

it("targets the filtered organization's default Space when the active one is hidden", () => {
  const spaces = [
    { id: "side", isDefault: false },
    { id: "work", isDefault: true },
  ];
  const selected = { value: "team" };
  expect(creationSpace({ spaces, selected }, "home")).toBe("work");
  expect(creationSpace({ spaces: spaces.slice(0, 1), selected }, "home")).toBe("side");
  expect(creationSpace({ spaces, selected }, "side")).toBeUndefined();
  expect(creationSpace({ spaces }, "home")).toBeUndefined();
});

it("skips a paused default even when it is the current Space and never falls back to another organization", () => {
  const paused = { id: "work", isDefault: true, paused: true };
  const side = { id: "side", isDefault: false };
  const selected = { value: "team" };
  expect(creationSpace({ spaces: [paused, side], selected }, "work")).toBe("side");
  expect(creationSpace({ spaces: [paused], selected }, "home")).toBe("work");
});
