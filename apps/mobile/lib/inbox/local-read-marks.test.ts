import { expect, it, vi } from "vitest";
import { applyReadMarks, createLocalReadMarks } from "./local-read-marks";

const rows = (unread: boolean) => [{ id: "a", unread }];
const shown = (marks: ReturnType<typeof createLocalReadMarks>, unread: boolean) =>
  applyReadMarks(marks.snapshot(), "bot", rows(unread))[0]?.unread;

it("clears the dot at once and keeps it clear through a load that started before the ack", () => {
  const marks = createLocalReadMarks();
  const reload = vi.fn();
  marks.onSettledAfterLoad(reload);
  const stale = marks.beginLoad();
  const settle = marks.write("bot", "a", false);
  expect(shown(marks, true)).toBe(false);

  settle(true);
  // The load began before the read landed, so its unread row is stale and a reload is asked for.
  marks.endLoad(stale, true);
  expect(shown(marks, true)).toBe(false);
  expect(reload).toHaveBeenCalledTimes(1);

  // A load that began after the read landed is the server's word, including newer messages.
  marks.endLoad(marks.beginLoad(), true);
  expect(shown(marks, true)).toBe(true);
  expect(marks.snapshot().size).toBe(0);
});

it("asks for no reload when no load raced the write", () => {
  const marks = createLocalReadMarks();
  const reload = vi.fn();
  marks.onSettledAfterLoad(reload);
  marks.write("bot", "a", false)(true);
  expect(reload).not.toHaveBeenCalled();
  expect(shown(marks, true)).toBe(false);
});

it("puts the server's state back when the write is refused or skipped", () => {
  const marks = createLocalReadMarks();
  const settle = marks.write("bot", "a", false);
  settle(false);
  expect(shown(marks, true)).toBe(true);
});

it("lets a later mark-unread win over an earlier read still in flight", () => {
  const marks = createLocalReadMarks();
  const read = marks.write("bot", "a", false);
  const unread = marks.write("bot", "a", true);
  expect(shown(marks, false)).toBe(true);

  // The earlier read failing does not undo the newer choice, nor does a load during either.
  read(false);
  const during = marks.beginLoad();
  marks.endLoad(during, true);
  expect(shown(marks, false)).toBe(true);
  const raced = marks.beginLoad();
  unread(true);
  marks.endLoad(raced, true);
  expect(shown(marks, false)).toBe(true);
  marks.endLoad(marks.beginLoad(), true);
  expect(marks.snapshot().size).toBe(0);
});

it("returns to the last accepted choice when a newer write fails before any load", () => {
  const marks = createLocalReadMarks();
  marks.write("bot", "a", true)(true);
  const read = marks.write("bot", "a", false);
  expect(shown(marks, false)).toBe(false);
  // The rows still hold the old load, which predates the accepted unread.
  read(false);
  expect(shown(marks, false)).toBe(true);
  marks.endLoad(marks.beginLoad(), true);
  expect(marks.snapshot().size).toBe(0);

  // Once a load has shown the accepted choice, a failed write leaves the rows as loaded.
  marks.write("bot", "a", true)(true);
  const during = marks.write("bot", "a", false);
  marks.endLoad(marks.beginLoad(), true);
  during(false);
  expect(marks.snapshot().size).toBe(0);
});
