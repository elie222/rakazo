import { describe, expect, it } from "vitest";
import type { MessageMenuEntry } from "./message-context-menu";
import { buildMessageContextMenu, messageMenuReaction } from "./message-context-menu";

const labels = {
  reply: "Reply",
  copy: "Copy",
  copyId: "Copy id",
  react: "React",
  quote: "Quote",
  speak: "Speak message",
  select: "Select text",
  selectMessages: "Select messages",
  unread: "Mark as unread",
};

const reactions = ["👍", "👎", "❤️", "😂", "🎉", "😮"] as const;

function ids(entries: readonly MessageMenuEntry[]): string[] {
  return entries.flatMap((entry) => [entry.id, ...(entry.subactions ? ids(entry.subactions) : [])]);
}

describe("message context menu", () => {
  it("leads with reply, copy, and react, then groups the rest inline", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { quote: true, react: true, speak: true, select: true },
    });
    expect(menu.map((entry) => entry.id)).toEqual(["reply", "copy", "react", "secondary"]);
    expect(menu.map((entry) => entry.symbol)).toEqual(["reply", "copy", "react", undefined]);
    const secondary = menu[3]!;
    expect(secondary).toMatchObject({ title: "", displayInline: true });
    expect(secondary.subactions?.map((entry) => entry.id)).toEqual(["quote", "speak", "select"]);
    expect(
      menu.find((entry) => entry.id === "react")?.subactions?.map((entry) => entry.title),
    ).toEqual([...reactions]);
    expect(ids(menu)).not.toContain("cancel");
  });

  it("only adds the optional place reminder inside the secondary menu", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      placeReminder: "Place reminder",
      include: { quote: false, react: false, speak: false, select: false },
    });
    expect(ids(menu)).toEqual(["reply", "copy", "secondary", "placeReminder"]);
  });

  it("puts copying the message id last in the inline section", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { quote: false, react: false, speak: true, select: false, copyId: true },
    });
    expect(ids(menu)).toEqual(["reply", "copy", "secondary", "speak", "copyId"]);
  });

  it("keeps read-only history copyable without reply, quote, or reaction actions", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { reply: false, quote: false, react: false, speak: true, select: true },
    });
    expect(ids(menu)).toEqual(["copy", "secondary", "speak", "select"]);
  });

  it("omits actions the message cannot perform", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { quote: false, react: false, speak: false, select: true },
    });
    expect(ids(menu)).toEqual(["reply", "copy", "secondary", "select"]);
  });

  it("drops the inline section when every secondary action is absent", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { quote: false, react: true, speak: false, select: false },
    });
    expect(menu.map((entry) => entry.id)).toEqual(["reply", "copy", "react"]);
  });

  it("offers Mark as unread right after Reply, only when asked", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { quote: true, react: false, speak: true, select: true, unread: true },
    });
    expect(menu.map((entry) => [entry.id, entry.title, entry.symbol])).toEqual([
      ["reply", "Reply", "reply"],
      ["unread", "Mark as unread", "unread"],
      ["copy", "Copy", "copy"],
      ["secondary", "", undefined],
    ]);
    expect(ids(menu.find((entry) => entry.id === "secondary")?.subactions ?? [])).toEqual([
      "quote",
      "speak",
      "select",
    ]);
    expect(
      ids(
        buildMessageContextMenu({
          labels,
          reactions,
          include: { quote: false, react: false, speak: false, select: false },
        }),
      ),
    ).not.toContain("unread");
  });

  it("offers Select messages after Select text, and only when asked", () => {
    const menu = buildMessageContextMenu({
      labels,
      reactions,
      include: { quote: false, react: false, speak: false, select: true, selectMessages: true },
    });
    expect(ids(menu.find((entry) => entry.id === "secondary")?.subactions ?? [])).toEqual([
      "select",
      "selectMessages",
    ]);
    expect(
      ids(
        buildMessageContextMenu({
          labels,
          reactions,
          include: { quote: false, react: false, speak: false, select: true },
        }),
      ),
    ).not.toContain("selectMessages");
  });

  it("reads a reaction id back out of a menu event", () => {
    expect(messageMenuReaction("reaction:🎉")).toBe("🎉");
    expect(messageMenuReaction("reply")).toBeNull();
  });
});
