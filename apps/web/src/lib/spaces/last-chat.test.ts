// @vitest-environment ctrl-dom
import { beforeEach, expect, it } from "vitest";
import { clearSpaceSelection, selectSpace } from "../query/rpc";
import { rememberLastChat, reopenLastChat } from "./last-chat";

const openedAt = (path: string) => {
  window.history.replaceState(null, "", path);
  reopenLastChat();
  return window.location.pathname + window.location.search;
};

beforeEach(() => localStorage.clear());

it("reopens the last bot or group when the app opens without naming a chat", () => {
  selectSpace("space-a");
  rememberLastChat("space-a", { botId: "bot-2" });
  expect(openedAt("/")).toBe("/app/bot-2");
  rememberLastChat("space-a", { groupId: "group-1" });
  expect(openedAt("/app")).toBe("/app/g/group-1");
});

it("leaves links, other pages and requested settings alone", () => {
  rememberLastChat("space-a", { botId: "bot-2" });
  for (const path of ["/app/bot-1", "/sign-in", "/app?settings=models"])
    expect(openedAt(path)).toBe(path);
});

it("does not reopen a chat from another Space or a signed-out account", () => {
  rememberLastChat("space-a", { botId: "bot-2" });
  selectSpace("space-b");
  expect(openedAt("/app")).toBe("/app");
  clearSpaceSelection();
  expect(openedAt("/app")).toBe("/app");
});
