import { BOT_AVATAR_FILE_PATH } from "@rakazo/contracts";
import { botPortrait, SHIPPED_BOT_AVATAR_SHAPE_KEYS } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import { widgetAvatar } from "./widget-avatar";

const avatar = (
  bot: { id?: string; color: string; avatarSet?: string | null },
  allowImage = true,
) => {
  const paths = new Map<string, string>();
  const images = new Map<string, string>();
  const result = widgetAvatar({ id: "bot-1", ...bot }, paths, images, allowImage);
  return { result, paths, images };
};
const photo = `data:image/png;base64,${Buffer.from("a photo").toString("base64")}`;
// The only names the native store writes (WidgetSnapshotStore.writeImages); it skips the rest.
const nativeName = /^[a-z0-9-]+\.jpg$/;

describe("widget avatar", () => {
  it("draws every shipped shape, the logo and organic bodies with their eyes", () => {
    const bots = [
      ...SHIPPED_BOT_AVATAR_SHAPE_KEYS.map((_, index) => ({ color: `#8B5CF6::shape_${index}` })),
      { color: "#14b8a6", avatarSet: "rakazo" },
      { color: "#14b8a6", avatarSet: "organic" },
      { id: "another", color: "#14b8a6", avatarSet: "organic" },
    ];
    for (const bot of bots) {
      const { result, paths } = avatar(bot);
      const portrait = botPortrait({ id: "bot-1", ...bot });
      expect(result, bot.color).toMatchObject({ kind: "art", body: "p0", color: portrait.color });
      if (result.kind !== "art" || portrait.kind === "image") throw new Error("not drawn");
      expect(result).toMatchObject({ fill: portrait.fill, eyeInk: portrait.eyeInk });
      // Both eyes, as two closed outlines, in the unit square give or take the control points
      // the widget crops as the notification's view box does.
      expect(result.eyes.match(/Z/g)).toHaveLength(2);
      for (const value of [...(paths.get("p0") ?? "").split(" "), ...result.eyes.split(" ")]) {
        if (/^[MLQCZ]$/.test(value)) continue;
        expect(Number(value)).toBeGreaterThanOrEqual(-0.25);
        expect(Number(value)).toBeLessThanOrEqual(1.25);
      }
    }
  });

  it("stores a shared body once", () => {
    const paths = new Map<string, string>();
    const images = new Map<string, string>();
    const shape = { color: "#8B5CF6::shape_2" };
    const one = widgetAvatar({ id: "a", ...shape }, paths, images, true);
    const two = widgetAvatar({ id: "b", ...shape }, paths, images, true);
    const other = widgetAvatar({ id: "c", color: "#8B5CF6::shape_3" }, paths, images, true);
    expect([one, two, other].map((entry) => entry.kind === "art" && entry.body)).toEqual([
      "p0",
      "p0",
      "p1",
    ]);
    expect(paths.size).toBe(2);
  });

  it("writes a photo the app holds as a file the native store accepts", () => {
    const { result, images } = avatar({ color: photo });
    expect(result).toMatchObject({ kind: "image" });
    if (result.kind !== "image") throw new Error("not a photo");
    expect(result.file).toMatch(nativeName);
    expect(images).toEqual(new Map([[result.file, photo]]));
    // A new picture (even of the same length) is a new file, so the widget never shows the old one.
    const replaced = avatar({ color: `${photo}AA` }).result;
    expect(replaced.kind === "image" && replaced.file).not.toBe(result.file);
    const sameLength = avatar({
      color: `data:image/png;base64,${Buffer.from("b photo").toString("base64")}`,
    }).result;
    expect(sameLength.kind === "image" && sameLength.file).toMatch(nativeName);
    expect(sameLength.kind === "image" && sameLength.file).not.toBe(result.file);
  });

  it("draws a plain circle for a photo it cannot or may not write", () => {
    expect(avatar({ color: photo }, false)).toMatchObject({
      result: { kind: "plain" },
      images: new Map(),
    });
    // Reading a server file would need the network and the session.
    const file = `${BOT_AVATAR_FILE_PATH}/space-1/bot-1/${"a".repeat(32)}`;
    expect(avatar({ color: file }).result.kind).toBe("plain");
  });
});
