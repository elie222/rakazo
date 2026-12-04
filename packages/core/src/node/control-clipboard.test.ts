import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CLIPBOARD_WATCHER_PROGRAM } from "./control-clipboard.js";

const hasPython = spawnSync("python3", ["--version"]).status === 0;

/**
 * Runs the watcher's own decision for one change of CUT_BUFFER0, with the X server, xclip and
 * xdotool replaced by the given state, and reports what it took, how often it pressed the paste
 * key, and whether it emptied the buffer.
 */
const DECIDE = `
import ast, json, sys
source = open(sys.argv[1]).read()
tree = ast.parse(source)
wanted = {"holds_clipboard", "holds_primary", "reclaim_primary", "client_text", "on_buffer_change"}
module = ast.Module(body=[node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in wanted], type_ignores=[])
marks = [node for node in tree.body if isinstance(node, ast.Assign) and isinstance(node.targets[0], ast.Name) and node.targets[0].id.endswith("_MARK")]
case = json.loads(sys.argv[2])
log = {"taken": [], "pressed": 0, "emptied": 0, "primary": []}
class Holder:
    def poll(self):
        return None
class X:
    def XGetSelectionOwner(self, _connection, selection):
        return case.get("primaryOwner", 0) if selection == "PRIMARY" else case["owner"]
def take(text, owner, for_paste):
    log["taken"].append(text.decode("utf-8"))
    return case.get("takes", True)
def claim_primary(text):
    # A claim after the paste key was pressed is too late for that paste.
    log["primary"].append(text.decode("utf-8") if not log["pressed"] else "too late")
def new_owner(_selection, _previous, _deadline):
    return 0x1800001
def press_paste():
    log["pressed"] += 1
def empty_buffer(raw):
    log["emptied"] += 1
space = {
    "x": X(),
    "connection": None,
    "clipboard": "CLIPBOARD",
    "primary": "PRIMARY",
    "primary_holder": Holder() if case.get("primaryOurs") else None,
    "primary_window": case.get("primaryOwner", 0) if case.get("primaryOurs") else 0,
    "claim_primary": claim_primary,
    "new_owner": new_owner,
    "time": __import__("time"),
    "OWNER_WAIT_SECONDS": 1,
    "holder": Holder() if case.get("ours") else None,
    "holder_window": case["owner"] if case.get("ours") else 0,
    "held": case.get("held", "").encode("utf-8"),
    "buffer_bytes": lambda: bytes(case["raw"]),
    "take": take,
    "press_paste": press_paste,
    "empty_buffer": empty_buffer,
}
exec(compile(ast.Module(body=marks, type_ignores=[]), "marks", "exec"), space)
exec(compile(module, "watcher", "exec"), space)
space["on_buffer_change"]()
print(json.dumps(log))
`;

const latin1 = (text: string) => [...text].map((character) => character.charCodeAt(0));
const utf8 = (text: string) => [...new TextEncoder().encode(text)];
const mark = (name: string) => [2, ...latin1(name), 3];
const PASTE = mark("rakazo-paste");
const PASTE_NOW = mark("rakazo-paste-now");
const COPY = mark("rakazo-copy");

describe("the control clipboard watcher", () => {
  it("never grabs or holds a key", () => {
    for (const keyHandling of [
      "XGrabKey",
      "XAllowEvents",
      "XKeysymToKeycode",
      "KEY_PRESS",
      "REPLAY_KEYBOARD",
      "ASYNC_KEYBOARD",
      "XK_INSERT",
      "drop_chord",
      "DROP_CHORD",
      "XTest",
      "--clearmodifiers",
      "keyup",
      "keydown",
    ]) {
      expect(CLIPBOARD_WATCHER_PROGRAM).not.toContain(keyHandling);
    }
  });

  it("sends one key, Shift+Insert, and only after taking text marked to be pasted", () => {
    expect(CLIPBOARD_WATCHER_PROGRAM.match(/"xdotool"[^\]]*\]/g)).toEqual([
      '"xdotool", "key", "shift+Insert"]',
    ]);
    // Defined once and called once.
    expect(CLIPBOARD_WATCHER_PROGRAM.split("press_paste()").length).toBe(3);
    expect(CLIPBOARD_WATCHER_PROGRAM).toContain("if taken and pastes:\n        press_paste()");
    expect(CLIPBOARD_WATCHER_PROGRAM).toContain("env=dict(os.environ, DISPLAY=display)");
  });

  it("serves a client's text as both CLIPBOARD and PRIMARY", () => {
    expect(CLIPBOARD_WATCHER_PROGRAM).toContain('serve("clipboard", text)');
    expect(CLIPBOARD_WATCHER_PROGRAM).toContain('serve("primary", text)');
    expect(CLIPBOARD_WATCHER_PROGRAM).toMatch(
      /def take\(text, previous_owner, for_paste\):[\s\S]*claim_primary\(text\)/,
    );
  });

  it("waits for PRIMARY's new owner too before a paste", () => {
    expect(CLIPBOARD_WATCHER_PROGRAM).toMatch(
      /if for_paste:\n {8}primary_window = new_owner\(primary, previous_primary, deadline\)/,
    );
  });

  it("no longer guesses which unmarked buffer is an application's own", () => {
    expect(CLIPBOARD_WATCHER_PROGRAM).not.toContain("is_app_copy");
  });

  it.skipIf(!hasPython)("is a valid Python program", () => {
    const result = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
      input: CLIPBOARD_WATCHER_PROGRAM,
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  describe.skipIf(!hasPython)("a change of CUT_BUFFER0", () => {
    const decide = (scenario: {
      raw: number[];
      owner: number;
      ours?: boolean;
      held?: string;
      takes?: boolean;
      primaryOwner?: number;
      primaryOurs?: boolean;
    }) => {
      const dir = mkdtempSync(path.join(tmpdir(), "rakazo-watcher-"));
      try {
        const program = path.join(dir, "watcher.py");
        writeFileSync(program, CLIPBOARD_WATCHER_PROGRAM);
        const result = spawnSync("python3", ["-c", DECIDE, program, JSON.stringify(scenario)], {
          encoding: "utf8",
        });
        expect(result.stderr).toBe("");
        return JSON.parse(result.stdout) as {
          taken: string[];
          pressed: number;
          emptied: number;
          primary: string[];
        };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const chrome = 0x1200007;

    it("takes a client's text, without its mark, over a browser that owns the clipboard", () => {
      const result = decide({ raw: [...PASTE, ...utf8("from the PC")], owner: chrome });
      expect(result).toEqual({ taken: ["from the PC"], pressed: 0, emptied: 1, primary: [] });
    });

    it("takes a client's text when nothing owns the clipboard", () => {
      const result = decide({ raw: [...PASTE, ...utf8("שלום 😀")], owner: 0 });
      expect(result.taken).toEqual(["שלום 😀"]);
    });

    it("takes PC text the length of a computer copy in Hebrew", () => {
      // The computer copied "שלום" and an older watcher took "test" for a terminal's own write.
      const result = decide({ raw: [...PASTE, ...utf8("test")], owner: chrome });
      expect(result.taken).toEqual(["test"]);
    });

    it("takes text in Latin-1 from an older client", () => {
      const result = decide({ raw: [...PASTE, ...latin1("café")], owner: chrome });
      expect(result.taken).toEqual(["café"]);
    });

    it.each([
      ["a terminal's own selection", utf8("selected")],
      ["a terminal's selection outside Latin-1", latin1("??")],
      ["text x11vnc kept from before", utf8("old clipboard")],
      ["this watcher's own copy", [...COPY, ...utf8("copy")]],
      ["an emptied buffer", []],
    ])("leaves %s alone", (_name, raw) => {
      const untouched = { taken: [], pressed: 0, emptied: 0, primary: [] };
      expect(decide({ raw, owner: chrome })).toEqual(untouched);
      expect(decide({ raw, owner: 0 })).toEqual(untouched);
    });

    it("replaces its own owner only with different text", () => {
      const owner = 0x1600001;
      const again = decide({ raw: [...PASTE, ...utf8("again")], owner, ours: true, held: "again" });
      expect(again.taken).toEqual([]);
      const newer = decide({ raw: [...PASTE, ...utf8("newer")], owner, ours: true, held: "older" });
      expect(newer.taken).toEqual(["newer"]);
    });

    it("pastes text marked to be pasted once it has taken it", () => {
      const result = decide({ raw: [...PASTE_NOW, ...utf8("one\ntwo")], owner: chrome });
      expect(result).toEqual({ taken: ["one\ntwo"], pressed: 1, emptied: 1, primary: [] });
    });

    it("pastes the same text again without taking it again", () => {
      const owner = 0x1600001;
      const raw = [...PASTE_NOW, ...utf8("again")];
      const primaryOwner = 0x1700001;
      expect(
        decide({ raw, owner, ours: true, held: "again", primaryOwner, primaryOurs: true }),
      ).toEqual({ taken: [], pressed: 1, emptied: 1, primary: [] });
    });

    it("claims PRIMARY back before pasting the same text again after a selection took it", () => {
      const owner = 0x1600001;
      const raw = [...PASTE_NOW, ...utf8("again")];
      // A selection in a terminal or a browser owns PRIMARY now, and a plain xterm's
      // Shift+Insert would paste it.
      const selection = { primaryOwner: 0x1900002, primaryOurs: false };
      expect(decide({ raw, owner, ours: true, held: "again", ...selection })).toEqual({
        taken: [],
        pressed: 1,
        emptied: 1,
        primary: ["again"],
      });
    });

    it("leaves PRIMARY alone when the same text comes again only to be held", () => {
      const owner = 0x1600001;
      const raw = [...PASTE, ...utf8("again")];
      const result = decide({ raw, owner, ours: true, held: "again", primaryOwner: 0x1900002 });
      expect(result).toEqual({ taken: [], pressed: 0, emptied: 1, primary: [] });
    });

    it("presses nothing when it could not take the text, so no older text is pasted", () => {
      const result = decide({ raw: [...PASTE_NOW, ...utf8("lost")], owner: chrome, takes: false });
      expect(result.pressed).toBe(0);
    });
  });
});
