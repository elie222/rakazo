import { BOT_COLOR_LIST, BOT_COLORS } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { ORGANIC_AVATAR_HEART_FAMILY, organicAvatarFamily } from "../avatars/avatar-shape.js";
import { DEFAULT_BOT_AVATAR_COLOR } from "../avatars/bot-avatar-colors.js";
import {
  botLookState,
  botLookWithColor,
  botLookWithShape,
  existingBotsForSpace,
  newBotLook,
  newBotLookInput,
  newBotPreviewIdentity,
  reseedBotLook,
} from "./bot-look.js";

describe("newBotLook", () => {
  it("reserves a valid id that never draws the heart body", () => {
    for (let index = 0; index < 50; index++) {
      const look = newBotLook();
      expect(look.id).toMatch(/^c[a-z0-9]{24}$/);
      expect(organicAvatarFamily(look.id)).not.toBe(ORGANIC_AVATAR_HEART_FAMILY);
    }
  });

  it("picks randomly from the least-used colors, counting shaped and earlier hex values", () => {
    const yellow = BOT_COLOR_LIST.find((color) => color.id === "yellow")!;
    const [unusedA, unusedB] = BOT_COLORS.slice(-2);
    const existing = [
      ...BOT_COLORS.slice(0, -2).map((color, index) => ({
        id: `bot-${index}`,
        color:
          color === yellow.hex ? yellow.previousHex! : index === 0 ? `${color}::shape_2` : color,
      })),
      { id: "bot-yellow-2", color: yellow.hex },
      { id: "bot-photo", color: "data:image/webp;base64,AAAA" },
    ];
    const picks = new Set(
      Array.from({ length: 10 }, (_, i) => newBotLook(existing, () => i / 10).color),
    );
    expect(picks).toEqual(new Set([unusedA, unusedB]));

    // Once every color is used at least once, pick among the least-used ones (never the twice-used yellow).
    const allUsed = [...existing, { id: "bot-a", color: unusedA }, { id: "bot-b", color: unusedB }];
    for (let i = 0; i < 20; i++) {
      expect(newBotLook(allUsed, () => i / 20).color).not.toBe(yellow.hex);
    }
  });

  it("ignores rakazo logo bots when balancing organic looks", () => {
    const logoLook = newBotLook([], () => 0);
    const others = new Set<number>();
    const existing = [
      { id: logoLook.identity, color: BOT_COLORS[0], avatarSet: "rakazo" as const },
    ];
    for (let i = 0; i < 20; i++) {
      others.add(organicAvatarFamily(newBotLook(existing, () => i / 20).identity));
    }
    expect(others.has(organicAvatarFamily(logoLook.identity))).toBe(true);
  });

  it("preserves the reserved id when reseeding and prefers live bots over a space snapshot", () => {
    const initial = newBotLook([], () => 0);
    const unused = BOT_COLORS.at(-1)!;
    const live = BOT_COLORS.slice(0, -1).map((color, index) => ({ id: `live-${index}`, color }));
    const spaces = [{ id: "space-a", bots: [{ id: "stale", color: unused }] }];
    expect(existingBotsForSpace("space-a", spaces, live)).toBe(live);
    expect(existingBotsForSpace("space-a", spaces, undefined)).toBe(spaces[0]!.bots);
    const reseeded = reseedBotLook(initial, live, () => 0);
    expect(reseeded.id).toBe(initial.id);
    expect(reseeded.color).toBe(unused);
  });

  it("keeps the preview's look through creation", () => {
    const look = { id: "c".padEnd(25, "a"), color: "#2A92FE", identity: "look-3-0" };
    expect(newBotPreviewIdentity("rakazo", look)).toBe(look.id);
    expect(newBotLookInput("rakazo", look)).toEqual({ color: look.color, id: look.id });
    expect(newBotPreviewIdentity("organic", look)).toBe(look.identity);
    expect(newBotLookInput("organic", look)).toEqual({
      color: look.color,
      avatarFamily: organicAvatarFamily(look.identity),
    });
    const shaped = { ...look, color: "#2A92FE::shape_2" };
    expect(newBotLookInput("organic", shaped)).toEqual({ color: shaped.color });
    expect(newBotLookInput("rakazo", shaped)).toEqual({ color: look.color, id: look.id });
  });
});

describe("botLookState", () => {
  it("keeps the shape when the color changes and the color when the shape changes", () => {
    expect(botLookWithColor("#00C972::shape_3", "#FF781C")).toBe("#FF781C::shape_3");
    expect(botLookWithColor("#00C972", "#FF781C")).toBe("#FF781C");
    expect(botLookState(botLookWithShape("#FF781C", 5))).toEqual({
      photo: false,
      shapeIndex: 5,
      color: "#FF781C",
      defaultLook: false,
    });
  });

  it("selects a color saved as its earlier value", () => {
    expect(botLookState("#8B5CF6").color).toBe("#A97EFE");
  });

  it("replaces a photo with a plain color", () => {
    const photo = "data:image/webp;base64,AAAA";
    expect(botLookState(photo)).toEqual({
      photo: true,
      shapeIndex: null,
      color: DEFAULT_BOT_AVATAR_COLOR,
      defaultLook: false,
    });
    expect(botLookWithColor(photo, "#2A92FE")).toBe("#2A92FE");
  });
});
