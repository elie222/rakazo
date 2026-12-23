import { expect, it } from "vitest";
import { pointPhrase } from "./point-working";

it("maps live activity to the short point panel phrases", () => {
  expect(pointPhrase("Using service: Linear")).toEqual(["service", "Linear"]);
  expect(pointPhrase("Using github: list_issues")).toEqual(["service", "github"]);
  expect(pointPhrase("Running on your computer: ls")).toBe("computer");
  expect(pointPhrase("Looking at Slack")).toBe("computer");
  expect(pointPhrase("Searching the web: weather")).toBe("reading");
  expect(pointPhrase("Reading page: example.com")).toBe("reading");
  expect(pointPhrase("Reading notes.md")).toBe("reading");
  expect(pointPhrase("Reading skill: triage")).toBe("reading");
  expect(pointPhrase("Searching memory archive")).toBe("reading");
  expect(pointPhrase("Using bash")).toBe("done");
  expect(pointPhrase("Writing the page code")).toBe("done");
});

it("does not say the bot is on your computer when it is using its own", () => {
  expect(pointPhrase("Looking at the screen")).toBe("done");
  expect(pointPhrase("Operating the computer")).toBe("done");
});
