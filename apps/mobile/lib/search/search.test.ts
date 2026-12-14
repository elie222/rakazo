import type { SearchHit } from "@autobots/contracts";
import { describe, expect, it } from "vitest";
import { mobileSearchDestination } from "./search-destination.js";

describe("mobileSearchDestination", () => {
  const base = {
    botId: "bot-1",
    botName: "Scout",
    title: "Result",
    snippet: "match",
  } as const;

  it("opens a conversation on the thread itself, at the newest message", () => {
    const hit: SearchHit = {
      ...base,
      kind: "conversation",
      messageId: "older-reply",
      seq: 2,
    };
    expect(mobileSearchDestination(hit)).toEqual({
      pathname: "/thread",
      params: { botId: "bot-1", name: "Scout" },
    });
  });

  it("opens message matches in their thread", () => {
    const hit: SearchHit = { ...base, kind: "message", messageId: "message-1", seq: 4 };
    expect(mobileSearchDestination(hit)).toEqual({
      pathname: "/thread",
      params: { botId: "bot-1", name: "Scout", messageId: "message-1" },
    });
  });

  it("opens routine matches on the routine detail screen", () => {
    const hit: SearchHit = { ...base, kind: "routine", routineId: "routine-1" };
    expect(mobileSearchDestination(hit)).toEqual({
      pathname: "/routine",
      params: { botId: "bot-1", botName: "Scout", routineId: "routine-1" },
    });
  });

  it("opens a group conversation on the newest messages", () => {
    const hit: SearchHit = {
      kind: "conversation",
      groupId: "group-1",
      groupName: "Squad",
      title: "Squad",
      snippet: "Squad",
      messageId: "older-reply",
    };
    expect(mobileSearchDestination(hit)).toEqual({
      pathname: "/group-thread",
      params: { groupId: "group-1", name: "Squad" },
    });
  });

  it("opens group matches in the group thread", () => {
    const hit: SearchHit = {
      kind: "message",
      groupId: "group-1",
      groupName: "Squad",
      title: "Squad",
      snippet: "match",
      messageId: "message-1",
      seq: 2,
    };
    expect(mobileSearchDestination(hit)).toEqual({
      pathname: "/group-thread",
      params: { groupId: "group-1", name: "Squad", messageId: "message-1" },
    });
  });
});
