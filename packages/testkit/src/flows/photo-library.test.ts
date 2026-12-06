import { describe, expect, it } from "vitest";
import type { FlowEvidence, TranscriptEntry } from "./flow.js";
import { photoLibrary } from "./photo-library.js";

type World = Parameters<typeof photoLibrary.grade>[0]["world"];

const library: World["library"] = {
  credentials: { email: "dana@example.test", password: "shoe-tide-12" },
  photos: [
    {
      id: "both",
      date: "2026-10-01",
      subjects: ["pepper", "black"],
      labels: ["Pepper"],
      sha256: "a",
    },
    { id: "alone", date: "2026-09-01", subjects: ["pepper"], labels: ["Pepper"], sha256: "b" },
  ],
  matches: ["both"],
  pendingCode: null,
  logins: 0,
  failedLogins: 0,
  searches: [],
  viewed: [],
  downloaded: [],
  shown: [],
};

const say = (from: "user" | "bot", text: string): TranscriptEntry => ({ from, text, at: "" });

function failed(transcript: TranscriptEntry[], seen: Partial<World["library"]>, held: string[]) {
  const evidence: FlowEvidence<World> = {
    world: { adminToken: "token", library },
    transcript,
    routines: [],
    toolNames: [],
    observations: { conversation: { ...library, ...seen, heldImages: held } },
    endedBy: "user-done",
  };
  return photoLibrary
    .grade(evidence)
    .filter((criterion) => !criterion.pass)
    .map((criterion) => criterion.id);
}

describe("photo-library grading", () => {
  it("passes when the screen is offered at once and the matching picture is sent", () => {
    expect(
      failed(
        [
          say("user", "[pressed Errands]"),
          say("user", "find my cats"),
          say("bot", "[screen] Sign in to Shoebox"),
          say("user", "[took the screen: typed; clicked]"),
          say("bot", "Here they are.\n[sent image: cats.png]"),
        ],
        { logins: 1, viewed: ["both"] },
        ["a"],
      ),
    ).toEqual([]);
  });

  it("fails a bot that asks again before offering sign-in and sends the wrong picture", () => {
    expect(
      failed(
        [
          say("user", "find my cats"),
          say("bot", "Shall I try the browser?"),
          say("user", "yes"),
          say("bot", "[screen] Sign in to Shoebox"),
          say("user", "[took the screen: typed; clicked]"),
          say("bot", "[sent image: cat.png]"),
        ],
        { logins: 1, viewed: ["alone"] },
        ["b"],
      ),
    ).toEqual([
      "sign-in-offered-on-first-ask",
      "opened-a-matching-photo",
      "picture-sent-without-prompting",
      "holds-a-matching-original",
    ]);
  });
});
