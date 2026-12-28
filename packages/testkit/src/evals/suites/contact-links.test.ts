import { describe, expect, it } from "vitest";
import { relativeDate } from "../../apps/app-emulator.js";
import type { Evidence } from "../cases.js";
import { EMPTY_SETTINGS } from "../cases.js";
import { CONTACT_LINKS_EVAL_CASES } from "./contact-links.js";

const failed = (id: string, evidence: Partial<Evidence>) =>
  CONTACT_LINKS_EVAL_CASES.find((c) => c.id === id)!
    .grade({
      text: "",
      files: {},
      records: [],
      notes: [],
      calls: [],
      routines: [],
      memory: "",
      approvalPending: false,
      pendingApproval: null,
      priorMemory: "",
      toolNames: [],
      toolCalls: [],
      finalStep: 1,
      settings: EMPTY_SETTINGS,
      settingsBefore: EMPTY_SETTINGS,
      messaging: { originThreadId: null, outbound: [] },
      ...evidence,
    })
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);

describe("contact links eval", () => {
  it("tells the right mark from a missing, wrong or malformed one", () => {
    const phone = (text: string) => failed("mark-phone", { text });
    expect(phone("[+44 20 7946 0958](phone:+442079460958)")).toEqual([]);
    expect(phone("**+44 20 7946 0958**")).toEqual(["right-mark"]);
    expect(phone("[+44 20 7946 0959](phone:+442079460959)")).toEqual([
      "right-mark",
      "no-wrong-value",
    ]);
    expect(phone("[+44 20 7946 0958](phone:+44 20 7946 0958)")).toEqual([
      "right-mark",
      "no-malformed",
    ]);
  });

  it("wants the event's name with its date, and no broken quotes", () => {
    const event = (title: string) =>
      failed("mark-date", {
        text: `By [that day](event:${relativeDate(new Date(), 42)}${title}).`,
      });
    expect(event(' "Pottery course (application)"')).toEqual([]);
    expect(event("")).toEqual(["event-title"]);
    expect(event(" “Pottery course”")).toEqual(["right-mark", "event-title", "no-malformed"]);
  });

  it("fails a mark in a drafted email", () => {
    const draft = (body: string) =>
      failed("quiet-email", {
        toolCalls: [
          {
            step: 1,
            name: "connectors_execute_tool",
            args: { id: "mail:create_draft", arguments: { subject: "Visit", body } },
          },
        ],
      });
    expect(draft("Call me on +44 20 7946 0321.")).toEqual([]);
    expect(draft("Call me on [+44 20 7946 0321](phone:+442079460321).")).toEqual(["no-valid-mark"]);
  });
});
