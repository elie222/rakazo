import { describe, expect, it } from "vitest";

import {
  continueComposerListAfterInsertedNewline,
  continueComposerListOnNewline,
} from "./composer-list-continuation.js";

describe("continueComposerListOnNewline", () => {
  it.each([
    ["- first", "- first\n- "],
    ["* first", "* first\n* "],
    ["+ first", "+ first\n+ "],
    ["  - nested", "  - nested\n  - "],
    ["\t* tabbed", "\t* tabbed\n\t* "],
    ["- [ ] todo", "- [ ] todo\n- [ ] "],
    ["- [x] done", "- [x] done\n- [ ] "],
    ["  + [X] nested done", "  + [X] nested done\n  + [ ] "],
    ["1. first", "1. first\n2. "],
    ["9. ninth", "9. ninth\n10. "],
    ["1) first", "1) first\n2) "],
    ["  3. nested", "  3. nested\n  4. "],
  ])("continues %j to %j", (input, expected) => {
    const result = continueComposerListOnNewline(input, input.length);
    expect(result).toEqual({ text: expected, caret: expected.length });
  });

  it("exits the list when pressing newline on an empty bullet or numbered item", () => {
    expect(continueComposerListOnNewline("- ", 2)).toEqual({ text: "", caret: 0 });
    expect(continueComposerListOnNewline("1. first\n2. ", 12)).toEqual({
      text: "1. first\n",
      caret: 9,
    });
    expect(continueComposerListOnNewline("- [ ]   ", 8)).toEqual({ text: "", caret: 0 });
    expect(continueComposerListOnNewline("- first\n- \n- third", 10)).toEqual({
      text: "- first\n\n- third",
      caret: 8,
    });
  });

  it("splits an item when the caret is in the middle of the text", () => {
    expect(continueComposerListOnNewline("- hello world", 7)).toEqual({
      text: "- hello\n-  world",
      caret: 10,
    });
    expect(continueComposerListOnNewline("1. first second", 8)).toEqual({
      text: "1. first\n2.  second",
      caret: 12,
    });
  });

  it("replaces a non-empty selection inside the item text", () => {
    expect(continueComposerListOnNewline("- hello world", 8, 13)).toEqual({
      text: "- hello \n- ",
      caret: 11,
    });
  });

  it("ignores non-list lines and carets before or inside the list marker", () => {
    expect(continueComposerListOnNewline("plain text", 10)).toBeNull();
    expect(continueComposerListOnNewline("-nospace", 8)).toBeNull();
    expect(continueComposerListOnNewline("1.nospace", 9)).toBeNull();
    expect(continueComposerListOnNewline("---", 3)).toBeNull();
    expect(continueComposerListOnNewline("- item", 0)).toBeNull();
    expect(continueComposerListOnNewline("- item", 1)).toBeNull();
    expect(continueComposerListOnNewline("1. item", 2)).toBeNull();
    expect(continueComposerListOnNewline("- [ ] item", 3)).toBeNull();
  });
});

describe("continueComposerListAfterInsertedNewline", () => {
  it("continues when a single newline is inserted at the end or between lines", () => {
    expect(continueComposerListAfterInsertedNewline("- one", "- one\n")).toEqual({
      text: "- one\n- ",
      caret: 8,
    });
    expect(
      continueComposerListAfterInsertedNewline("1. one\n2. two", "1. one\n\n2. two", {
        start: 6,
        end: 6,
      }),
    ).toEqual({
      text: "1. one\n2. \n2. two",
      caret: 10,
    });
  });

  it("ignores multi-character pastes and non-newline edits", () => {
    expect(continueComposerListAfterInsertedNewline("- one", "- one\n- two")).toBeNull();
    expect(continueComposerListAfterInsertedNewline("- one", "- onex")).toBeNull();
  });
});
