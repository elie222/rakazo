import { describe, expect, it } from "vitest";
import type { MobileMessage } from "../api/mobile-types";
import { displayedFrontierSeq } from "./displayed-frontier";

const msg = (seq: number, id = `m-${seq}`): MobileMessage => ({ id, seq }) as MobileMessage;

describe("displayedFrontierSeq", () => {
  it("uses the whole snapshot when there is no pinned window", () => {
    expect(displayedFrontierSeq([msg(1), msg(2), msg(11)], null)).toBe(11);
  });

  it("stops at the pinned newer cursor and ignores the hidden live tail (#8449)", () => {
    // The backing snapshot merged the latest page (through 11) with an older search page.
    const messages = [msg(1), msg(2), msg(3), msg(9), msg(10), msg(11)];
    expect(displayedFrontierSeq(messages, 5)).toBe(3);
  });

  it("ignores progress/subagent projections even when they carry an event-space sequence", () => {
    const messages = [
      msg(4),
      { id: "progress:run-1", seq: 99 } as MobileMessage,
      { id: "subagent:run-2", seq: 120 } as MobileMessage,
    ];
    expect(displayedFrontierSeq(messages, null)).toBe(4);
  });

  it("returns undefined when no rendered message has a sequence", () => {
    expect(displayedFrontierSeq([{ id: "progress:run-1" } as MobileMessage], null)).toBeUndefined();
  });
});
