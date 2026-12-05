import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachMobileKeyboard } from "../../computer/mobile-keyboard.js";
import {
  createRemoteKeys,
  isRepeatingKey,
  REMOTE_KEYS,
  REMOTE_SHORTCUTS,
  shiftedKeysym,
  shortcutsFor,
} from "../../computer/remote-keys.js";
import { COMPUTER_IMAGE_CONTEXT_FILES } from "./computer-image-files.js";

const CTRL = 0xffe3;
const SHIFT = 0xffe1;
const ALT = 0xffe9;
const BACKSPACE = 0xff08;
const LEFT = 0xff51;
const ESCAPE = 0xff1b;
const DELETE = 0xffff;
const TAB = 0xff09;
const ISO_LEFT_TAB = 0xfe20;

type SentKey = [number, string | undefined, boolean | undefined];

function keysFixture(viewOnly = false) {
  const sent: SentKey[] = [];
  const onChange = vi.fn();
  const rfb = {
    viewOnly,
    sendKey: (keysym: number, code?: string, down?: boolean) => {
      sent.push([keysym, code, down]);
    },
  };
  return { sent, onChange, rfb, keys: createRemoteKeys(rfb, { onChange, lookupKeysym }) };
}

// noVNC's lookup for a few characters: the old X keysyms of ł, Ł, Cyrillic а and А, and Hebrew
// alef, then the code point plus the base for anything else beyond Latin-1.
const OLD_KEYSYMS: Record<number, number> = {
  0x142: 0x1b3,
  0x141: 0x1a3,
  0x430: 0x6c1,
  0x410: 0x6e1,
  0x5d0: 0xce0,
};
function lookupKeysym(codePoint: number) {
  if (codePoint >= 0x20 && codePoint <= 0xff) return codePoint;
  return OLD_KEYSYMS[codePoint] ?? 0x1000000 + codePoint;
}

const ctrlDown: SentKey = [CTRL, "ControlLeft", true];
const ctrlUp: SentKey = [CTRL, "ControlLeft", false];
const shiftDown: SentKey = [SHIFT, "ShiftLeft", true];
const shiftUp: SentKey = [SHIFT, "ShiftLeft", false];
const leftDown: SentKey = [LEFT, "ArrowLeft", true];
const leftUp: SentKey = [LEFT, "ArrowLeft", false];
const wheelStep: SentKey = [0, "wheel", undefined];

describe("REMOTE_KEYS", () => {
  it("has every key in the panel, each with a keysym and a code", () => {
    const names = [
      "Control",
      "Alt",
      "Shift",
      "Super",
      "Escape",
      "Tab",
      "Return",
      "Backspace",
      "Delete",
      "Insert",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "ArrowLeft",
      "ArrowUp",
      "ArrowRight",
      "ArrowDown",
      ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
      "PrintScreen",
      "ContextMenu",
    ];
    expect(Object.keys(REMOTE_KEYS).sort()).toEqual([...names].sort());
    for (const name of names) {
      expect(REMOTE_KEYS[name]?.keysym).toBeGreaterThan(0);
      expect(REMOTE_KEYS[name]?.code).toBeTruthy();
    }
    expect(REMOTE_KEYS.F12).toEqual({ keysym: 0xffc9, code: "F12" });
    expect(REMOTE_KEYS.Super).toEqual({ keysym: 0xffeb, code: "MetaLeft" });
  });

  it("repeats only arrows, Backspace and Delete", () => {
    for (const name of ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown", "Backspace", "Delete"]) {
      expect(isRepeatingKey(name)).toBe(true);
    }
    for (const name of ["Escape", "Return", "Tab", "F5", "Control", "PageDown", "toString"]) {
      expect(isRepeatingKey(name)).toBe(false);
    }
  });
});

describe("createRemoteKeys", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds a modifier on one tap and lets go of it on the next", () => {
    const { keys, onChange, sent } = keysFixture();
    expect(keys.modifierHeld("Control")).toBe(false);
    keys.toggleModifier("Control");
    expect(keys.modifierHeld("Control")).toBe(true);
    keys.toggleModifier("Control");
    expect(keys.modifierHeld("Control")).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(sent).toEqual([]);
  });

  it("ignores a name that is not a modifier", () => {
    const { keys, onChange } = keysFixture();
    keys.toggleModifier("Escape");
    keys.toggleModifier("constructor");
    expect(keys.modifierHeld("Escape")).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("keeps a held modifier across keys, and sends none once it is let go", () => {
    const { keys, sent, onChange } = keysFixture();
    keys.toggleModifier("Shift");
    onChange.mockClear();
    keys.tap("ArrowLeft");
    keys.tap("ArrowLeft");
    expect(sent).toEqual([
      shiftDown,
      leftDown,
      leftUp,
      shiftUp,
      shiftDown,
      leftDown,
      leftUp,
      shiftUp,
    ]);
    expect(keys.modifierHeld("Shift")).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    keys.toggleModifier("Shift");
    sent.length = 0;
    keys.tap("ArrowLeft");
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
  });

  it("makes a chord from several held modifiers, such as Ctrl, Alt and Delete", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.toggleModifier("Alt");
    keys.tap("Delete");
    expect(sent).toEqual([
      ctrlDown,
      [ALT, "AltLeft", true],
      [DELETE, "Delete", true],
      [DELETE, "Delete", false],
      [ALT, "AltLeft", false],
      ctrlUp,
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
    expect(keys.modifierHeld("Alt")).toBe(true);
  });

  it("leaves a Ctrl held on the computer's keyboard down around a chord with Ctrl held", () => {
    const { keys, rfb, sent } = keysFixture();
    // noVNC's own keyboard on its canvas sends a hardware key straight to the computer.
    Object.assign(rfb, { _keyboard: { _keyDownList: { ControlLeft: CTRL } } });
    keys.toggleModifier("Control");
    keys.toggleModifier("Alt");
    keys.tap("Delete");
    expect(sent).toEqual([
      [ALT, "AltLeft", true],
      [DELETE, "Delete", true],
      [DELETE, "Delete", false],
      [ALT, "AltLeft", false],
    ]);
  });

  // x11vnc types the exact keysym and lifts a Shift that would change it.
  describe("a held Shift", () => {
    it("types a letter as its capital, with Shift down around it", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.applyToTap(0x61);
      expect(sent).toEqual([shiftDown, [0x41, undefined, true], [0x41, undefined, false], shiftUp]);
    });

    it("sends the shifted letter in a Ctrl+Shift chord", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Control");
      keys.toggleModifier("Shift");
      keys.applyToTap(0x74);
      expect(sent).toEqual([
        ctrlDown,
        shiftDown,
        [0x54, undefined, true],
        [0x54, undefined, false],
        shiftUp,
        ctrlUp,
      ]);
    });

    it("sends Tab as ISO_Left_Tab", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.tap("Tab");
      expect(sent).toEqual([
        shiftDown,
        [ISO_LEFT_TAB, "Tab", true],
        [ISO_LEFT_TAB, "Tab", false],
        shiftUp,
      ]);
    });

    it("keeps the keysym of a key Shift does not change, such as Home", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.tap("Home");
      expect(sent).toEqual([shiftDown, [0xff50, "Home", true], [0xff50, "Home", false], shiftUp]);
    });

    it("leaves a letter alone without Shift", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Control");
      keys.applyToTap(0x61);
      expect(sent).toEqual([ctrlDown, [0x61, undefined, true], [0x61, undefined, false], ctrlUp]);
    });

    it("presses and lifts a key from noVNC as the same shifted keysym", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.keyEvent(0x61, "KeyA", true);
      keys.keyEvent(0x61, "KeyA", false);
      expect(sent).toEqual([shiftDown, [0x41, "KeyA", true], [0x41, "KeyA", false], shiftUp]);
    });

    it("types a capital for a letter noVNC gives an old X keysym, such as ł", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.applyToTap(0x1b3);
      keys.keyEvent(0x6c1, undefined, true);
      keys.keyEvent(0x6c1, undefined, false);
      expect(sent).toEqual([
        shiftDown,
        [0x1a3, undefined, true],
        [0x1a3, undefined, false],
        shiftUp,
        shiftDown,
        [0x6e1, undefined, true],
        [0x6e1, undefined, false],
        shiftUp,
      ]);
    });

    it("reads old X keysyms back only through noVNC's lookup", () => {
      expect(shiftedKeysym(0x1b3, lookupKeysym)).toBe(0x1a3);
      expect(shiftedKeysym(0x6c1, lookupKeysym)).toBe(0x6e1);
      expect(shiftedKeysym(0x6e1, lookupKeysym)).toBe(0x6e1);
      // Alef has no capital, and keys stay keys.
      expect(shiftedKeysym(0xce0, lookupKeysym)).toBe(0xce0);
      expect(shiftedKeysym(LEFT, lookupKeysym)).toBe(LEFT);
      expect(shiftedKeysym(TAB, lookupKeysym)).toBe(ISO_LEFT_TAB);
      expect(shiftedKeysym(0x7a, lookupKeysym)).toBe(0x5a);
      // A capital goes as noVNC would send it typed.
      expect(shiftedKeysym(0x1000142, lookupKeysym)).toBe(0x1a3);
      expect(shiftedKeysym(0x1b3)).toBe(0x1b3);
    });

    it("maps characters the way the image's US keymap does", () => {
      expect(shiftedKeysym(0x7a)).toBe(0x5a);
      expect(shiftedKeysym(0x5a)).toBe(0x5a);
      expect(shiftedKeysym(0x31)).toBe(0x21);
      expect(shiftedKeysym(0x2f)).toBe(0x3f);
      expect(shiftedKeysym(0x5c)).toBe(0x7c);
      expect(shiftedKeysym(0x27)).toBe(0x22);
      expect(shiftedKeysym(0x60)).toBe(0x7e);
      expect(shiftedKeysym(0x20)).toBe(0x20);
      // é to É, while ß, ÿ and µ have no capital in Latin-1.
      expect(shiftedKeysym(0xe9)).toBe(0xc9);
      expect(shiftedKeysym(0xdf)).toBe(0xdf);
      expect(shiftedKeysym(0xff)).toBe(0xff);
      expect(shiftedKeysym(0xb5)).toBe(0xb5);
      expect(shiftedKeysym(0xf7)).toBe(0xf7);
      // A Unicode keysym stays one: ā to Ā, and ı stays, as its capital is the Latin-1 I.
      expect(shiftedKeysym(0x1000101)).toBe(0x1000100);
      expect(shiftedKeysym(0x1000131)).toBe(0x1000131);
      expect(shiftedKeysym(TAB)).toBe(ISO_LEFT_TAB);
      // Arrows, Home, End, Delete, Return, Backspace and F10 keep theirs.
      for (const keysym of [LEFT, 0xff50, 0xff57, DELETE, 0xff0d, BACKSPACE, 0xffc7]) {
        expect(shiftedKeysym(keysym)).toBe(keysym);
      }
    });
  });

  describe("shortcuts the PC browser keeps for itself", () => {
    const F4 = 0xffc1;
    const SUPER = 0xffeb;
    const SUPER_R = 0xffec;
    const key = (keysym: number, code: string): SentKey[] => [
      [keysym, code, true],
      [keysym, code, false],
    ];
    const altDown: SentKey = [ALT, "AltLeft", true];
    const altUp: SentKey = [ALT, "AltLeft", false];

    it("lists eight shortcuts for every computer, and Win for Windows ones only", () => {
      const everywhere = [
        "CloseTab",
        "NewTab",
        "NewWindow",
        "ReopenTab",
        "NextTab",
        "SwitchWindow",
        "CloseWindow",
        "WindowMenu",
      ];
      expect(Object.keys(REMOTE_SHORTCUTS)).toEqual([...everywhere, "Win"]);
      expect(shortcutsFor("linux")).toEqual(everywhere);
      expect(shortcutsFor("mac")).toEqual(everywhere);
      expect(shortcutsFor("windows")).toEqual([...everywhere, "Win"]);
      expect(isRepeatingKey("CloseTab")).toBe(false);
    });

    it("sends each one as a single press with its own modifiers around it", () => {
      const cases: Array<[string, SentKey[]]> = [
        ["CloseTab", [ctrlDown, ...key(0x77, "KeyW"), ctrlUp]],
        ["NewTab", [ctrlDown, ...key(0x74, "KeyT"), ctrlUp]],
        ["NewWindow", [ctrlDown, ...key(0x6e, "KeyN"), ctrlUp]],
        ["ReopenTab", [ctrlDown, shiftDown, ...key(0x54, "KeyT"), shiftUp, ctrlUp]],
        ["NextTab", [ctrlDown, ...key(TAB, "Tab"), ctrlUp]],
        ["SwitchWindow", [altDown, ...key(TAB, "Tab"), altUp]],
        ["CloseWindow", [altDown, ...key(F4, "F4"), altUp]],
        ["WindowMenu", [altDown, ...key(0x20, "Space"), altUp]],
        ["Win", [[SUPER_R, "MetaRight", undefined]]],
      ];
      for (const [name, expected] of cases) {
        const { keys, sent } = keysFixture();
        keys.tap(name);
        expect(sent, name).toEqual(expected);
      }
    });

    it("sends Shift+Alt+Tab with Shift held, as one whole press", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.tap("SwitchWindow");
      expect(sent).toEqual([altDown, shiftDown, ...key(ISO_LEFT_TAB, "Tab"), shiftUp, altUp]);
    });

    it("adds a Shift the person holds on the PC keyboard, and leaves it down", () => {
      const { keys, sent, rfb } = keysFixture();
      Reflect.set(rfb, "_keyboard", { _keyDownList: { ShiftLeft: SHIFT } });
      keys.tap("NextTab");
      expect(sent).toEqual([ctrlDown, ...key(ISO_LEFT_TAB, "Tab"), ctrlUp]);
    });

    it("treats a right Shift held on the PC or the phone's keyboard like the left one", () => {
      const onCanvas = keysFixture();
      Reflect.set(onCanvas.rfb, "_keyboard", { _keyDownList: { ShiftRight: 0xffe2 } });
      onCanvas.keys.tap("SwitchWindow");
      expect(onCanvas.sent).toEqual([altDown, ...key(ISO_LEFT_TAB, "Tab"), altUp]);

      const onPhone = keysFixture();
      onPhone.keys.keyEvent(0xffe2, "ShiftRight", true);
      onPhone.sent.length = 0;
      onPhone.keys.tap("CloseTab");
      expect(onPhone.sent).toEqual([ctrlDown, ...key(0x57, "KeyW"), ctrlUp]);
    });

    it("adds the person's held modifiers, pressing a shared one once", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Shift");
      keys.tap("NextTab");
      expect(sent).toEqual([ctrlDown, shiftDown, ...key(ISO_LEFT_TAB, "Tab"), shiftUp, ctrlUp]);

      sent.length = 0;
      keys.toggleModifier("Shift");
      keys.toggleModifier("Control");
      keys.tap("CloseTab");
      expect(sent).toEqual([ctrlDown, ...key(0x77, "KeyW"), ctrlUp]);
      expect(keys.modifierHeld("Control")).toBe(true);
    });

    it("sends Win alone even while Super is held", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Super");
      keys.tap("Win");
      expect(sent).toEqual([[SUPER_R, "MetaRight", undefined]]);
    });

    it("never lifts the left Super a drag holds down", () => {
      const { keys, sent } = keysFixture();
      keys.toggleModifier("Super");
      const release = keys.holdPointerModifiers(() => {});
      keys.tap("Win");
      expect(sent).toEqual([
        [SUPER, "MetaLeft", true],
        [SUPER_R, "MetaRight", undefined],
      ]);
      release();
      expect(sent.at(-1)).toEqual([SUPER, "MetaLeft", false]);
    });

    it("sends no Win while the person holds the right Super, so it never lifts it", () => {
      const onPhone = keysFixture();
      onPhone.keys.keyEvent(SUPER_R, "MetaRight", true);
      onPhone.sent.length = 0;
      onPhone.keys.tap("Win");
      expect(onPhone.sent).toEqual([]);

      const onCanvas = keysFixture();
      Reflect.set(onCanvas.rfb, "_keyboard", { _keyDownList: { MetaRight: SUPER_R } });
      onCanvas.keys.tap("Win");
      expect(onCanvas.sent).toEqual([]);
    });

    it("sends nothing in view-only mode", () => {
      const { keys, sent } = keysFixture(true);
      for (const name of Object.keys(REMOTE_SHORTCUTS)) keys.tap(name);
      expect(sent).toEqual([]);
    });
  });

  it("does not send a modifier or an unknown name as a tap", () => {
    const { keys, sent } = keysFixture();
    keys.tap("Control");
    keys.tap("NotAKey");
    keys.tap("constructor");
    expect(sent).toEqual([]);
  });

  it("wraps a click in held modifiers", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.withPointerModifiers(() => sent.push([0, "click", undefined]));
    expect(sent).toEqual([ctrlDown, [0, "click", undefined], ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("runs a click with no modifiers and sends no keys", () => {
    const { keys, sent } = keysFixture();
    const click = vi.fn();
    keys.withPointerModifiers(click);
    expect(click).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it("releases its modifiers when the pointer action throws", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    expect(() =>
      keys.withPointerModifiers(() => {
        throw new Error("no canvas");
      }),
    ).toThrow("no canvas");
    expect(sent).toEqual([ctrlDown, ctrlUp]);
  });

  it("holds Shift around a horizontal wheel step and sends it up again", () => {
    const { keys, sent } = keysFixture();
    keys.withPointerModifiers(() => sent.push([0, "wheel", undefined]), { shift: true });
    expect(sent).toEqual([shiftDown, [0, "wheel", undefined], shiftUp]);
    expect(keys.modifierHeld("Shift")).toBe(false);
  });

  it("keeps a held Shift through a lone horizontal wheel step", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Shift");
    keys.withPointerModifiers(() => sent.push([0, "wheel", undefined]), { shift: true });
    expect(sent).toEqual([shiftDown, [0, "wheel", undefined], shiftUp]);
    expect(keys.modifierHeld("Shift")).toBe(true);
    sent.length = 0;
    keys.tap("ArrowLeft");
    expect(sent).toEqual([shiftDown, leftDown, leftUp, shiftUp]);
  });

  it("applies a held Ctrl to every step of a scroll gesture and keeps it held", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const gesture = keys.startPointerGesture();
    for (let step = 0; step < 3; step += 1) gesture.run(() => sent.push(wheelStep));
    gesture.end();
    expect(sent).toEqual([
      ctrlDown,
      wheelStep,
      ctrlUp,
      ctrlDown,
      wheelStep,
      ctrlUp,
      ctrlDown,
      wheelStep,
      ctrlUp,
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("keeps a held Shift during and after a sideways gesture", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Shift");
    const gesture = keys.startPointerGesture();
    gesture.run(() => sent.push(wheelStep), { shift: true });
    expect(keys.modifierHeld("Shift")).toBe(true);
    gesture.end();
    expect(keys.modifierHeld("Shift")).toBe(true);
  });

  it("leaves a modifier held after the gesture began out of that gesture", () => {
    const { keys, sent } = keysFixture();
    const gesture = keys.startPointerGesture();
    keys.toggleModifier("Alt");
    gesture.run(() => sent.push(wheelStep));
    gesture.end();
    expect(sent).toEqual([wheelStep]);
    expect(keys.modifierHeld("Alt")).toBe(true);
  });

  it("stops applying a gesture's modifiers after releaseAll", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const gesture = keys.startPointerGesture();
    keys.releaseAll();
    gesture.run(() => sent.push(wheelStep));
    gesture.end();
    expect(sent).toEqual([wheelStep]);
    expect(keys.modifierHeld("Control")).toBe(false);
  });

  it("holds a held modifier down for a drag until released, and keeps it held", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    sent.push([0, "mousedown", undefined], [0, "mousemove", undefined], [0, "mouseup", undefined]);
    release();
    release();
    expect(sent).toEqual([
      ctrlDown,
      [0, "mousedown", undefined],
      [0, "mousemove", undefined],
      [0, "mouseup", undefined],
      ctrlUp,
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("does not lift a hardware Shift when a hold ends", () => {
    const { keys, sent } = keysFixture();
    keys.keyEvent(SHIFT, "ShiftLeft", true);
    keys.toggleModifier("Shift");
    sent.length = 0;
    keys.holdPointerModifiers()();
    expect(sent).toEqual([]);
  });

  it("leaves nothing held when releaseAll runs during a hold", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.releaseAll();
    expect(sent).toEqual([ctrlDown, ctrlUp]);
    sent.length = 0;
    release();
    expect(sent).toEqual([]);
    keys.tap("ArrowLeft");
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
  });

  it("lets a held drag drop before releaseAll lifts its modifiers", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers(() => {
      sent.push([0, "mouseup", undefined]);
      release();
    });
    keys.releaseAll();
    expect(sent).toEqual([ctrlDown, [0, "mouseup", undefined], ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(false);
  });

  it("still lifts every modifier when a drag's interrupt throws", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.holdPointerModifiers(() => {
      throw new Error("no canvas");
    });
    expect(() => keys.releaseAll()).toThrow("no canvas");
    expect(sent).toEqual([ctrlDown, ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(false);
  });

  it("does not lift a later press with a release left over from releaseAll", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.releaseAll();
    keys.keyEvent(CTRL, "ControlLeft", true);
    sent.length = 0;
    release();
    expect(sent).toEqual([]);
  });

  it("sends nothing from a hold or gesture in a view-only session", () => {
    const { keys, sent } = keysFixture(true);
    keys.toggleModifier("Control");
    const fn = vi.fn();
    const gesture = keys.startPointerGesture();
    gesture.run(fn, { shift: true });
    gesture.end();
    keys.holdPointerModifiers()();
    expect(sent).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
  });

  it("leaves a Shift held on a hardware keyboard down after a horizontal scroll", () => {
    const { keys, sent } = keysFixture();
    keys.keyEvent(SHIFT, "ShiftLeft", true);
    sent.length = 0;
    keys.withPointerModifiers(() => sent.push([0, "wheel", undefined]), { shift: true });
    expect(sent).toEqual([[0, "wheel", undefined]]);
  });

  it("leaves held modifiers out of an autocorrect Backspace", () => {
    const { keys, sent, onChange } = keysFixture();
    keys.toggleModifier("Control");
    onChange.mockClear();
    keys.applyToTap(BACKSPACE, "Backspace", { latched: false });
    expect(sent).toEqual([[BACKSPACE, "Backspace", undefined]]);
    expect(keys.modifierHeld("Control")).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("adds an explicit Control once, whether or not Control is held", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.applyToTap(99, undefined, { control: true });
    expect(sent).toEqual([ctrlDown, [99, undefined, true], [99, undefined, false], ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("sends an explicit Control alone when held modifiers are left out of this key", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Shift");
    keys.applyToTap(99, undefined, { control: true, latched: false });
    expect(sent).toEqual([ctrlDown, [99, undefined, true], [99, undefined, false], ctrlUp]);
    expect(keys.modifierHeld("Shift")).toBe(true);
  });

  it("repeats held keys with timed taps and stops cleanly", () => {
    const { keys, sent } = keysFixture();
    const tap: SentKey = [LEFT, "ArrowLeft", undefined];
    keys.startRepeat("ArrowLeft");
    expect(sent).toEqual([tap]);
    vi.advanceTimersByTime(399);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);
    vi.advanceTimersByTime(59);
    expect(sent).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(3);
    vi.advanceTimersByTime(120);
    expect(sent).toHaveLength(5);
    keys.stopRepeat();
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("applies a held modifier to every repeat of a held key", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Shift");
    keys.startRepeat("ArrowLeft");
    vi.advanceTimersByTime(400);
    expect(sent).toEqual([
      shiftDown,
      leftDown,
      leftUp,
      shiftUp,
      shiftDown,
      leftDown,
      leftUp,
      shiftUp,
    ]);
    keys.stopRepeat();
    expect(keys.modifierHeld("Shift")).toBe(true);
  });

  it("taps a key that does not repeat once, with no timer", () => {
    const { keys, sent } = keysFixture();
    keys.startRepeat("Escape");
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([[ESCAPE, "Escape", undefined]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts no repeat for a modifier", () => {
    const { keys, sent } = keysFixture();
    keys.startRepeat("Control");
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("replaces a running repeat when another key starts", () => {
    const { keys, sent } = keysFixture();
    keys.startRepeat("ArrowLeft");
    keys.startRepeat("Backspace");
    sent.length = 0;
    vi.advanceTimersByTime(400);
    expect(sent).toEqual([[BACKSPACE, "Backspace", undefined]]);
    keys.stopRepeat();
  });

  it("releases every modifier and stops repeat on releaseAll", () => {
    const { keys, sent, onChange } = keysFixture();
    keys.toggleModifier("Control");
    keys.toggleModifier("Alt");
    keys.keyEvent(SHIFT, "ShiftLeft", true);
    keys.startRepeat("ArrowLeft");
    onChange.mockClear();
    sent.length = 0;
    keys.releaseAll();
    expect(sent).toEqual([shiftUp]);
    expect(keys.modifierHeld("Control")).toBe(false);
    expect(keys.modifierHeld("Alt")).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    sent.length = 0;
    vi.advanceTimersByTime(1000);
    keys.releaseAll();
    expect(sent).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it("can lift what is down and stop repeat while held modifiers stay held", () => {
    const { keys, sent, onChange } = keysFixture();
    keys.toggleModifier("Control");
    keys.keyEvent(SHIFT, "ShiftLeft", true);
    keys.startRepeat("ArrowLeft");
    onChange.mockClear();
    sent.length = 0;
    keys.releaseAll({ keepHeld: true });
    expect(sent).toEqual([shiftUp]);
    expect(keys.modifierHeld("Control")).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds a held modifier down from keydown until the last held key lifts", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.keyEvent(0xff0d, "Enter", true);
    keys.keyEvent(0xff0d, "Enter", false);
    expect(sent).toEqual([ctrlDown, [0xff0d, "Enter", true], [0xff0d, "Enter", false], ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("releases a modifier held for a keydown on releaseAll, once", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.keyEvent(0xff0d, "Enter", true);
    keys.releaseAll();
    keys.keyEvent(0xff0d, "Enter", false);
    expect(sent).toEqual([ctrlDown, [0xff0d, "Enter", true], ctrlUp, [0xff0d, "Enter", false]]);
  });

  it("tells every subscriber, and stops after unsubscribing", () => {
    const { keys, onChange } = keysFixture();
    const listener = vi.fn();
    const unsubscribe = keys.subscribe(listener);
    keys.toggleModifier("Alt");
    unsubscribe();
    keys.toggleModifier("Alt");
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("U01: a delayed repeat starts after its delay and reports it", () => {
    const { keys, sent } = keysFixture();
    const onStart = vi.fn();
    keys.startRepeat("ArrowLeft", { delay: 120, onStart });
    vi.advanceTimersByTime(119);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(1);
    expect(onStart).toHaveBeenCalledOnce();
    keys.stopRepeat();
  });

  it("U01: stopRepeat and releaseAll cancel a delayed repeat and report it", () => {
    for (const stop of ["stopRepeat", "releaseAll", "keyboardClosed"] as const) {
      const { keys, sent } = keysFixture();
      const onStart = vi.fn();
      const onCancel = vi.fn();
      keys.startRepeat("Backspace", { delay: 120, onStart, onCancel });
      keys[stop]();
      vi.advanceTimersByTime(2000);
      expect(sent).toEqual([]);
      expect(onStart).not.toHaveBeenCalled();
      expect(onCancel).toHaveBeenCalledOnce();
    }
  });

  it("U01: the returned function ends only its own press, and quietly", () => {
    const { keys, sent } = keysFixture();
    const onCancel = vi.fn();
    const stopHeld = keys.startRepeat("ArrowLeft");
    const dropWaiting = keys.startRepeat("Backspace", { delay: 120, onCancel });
    dropWaiting();
    expect(onCancel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(460);
    expect(sent.every(([keysym]) => keysym === LEFT)).toBe(true);
    expect(sent.length).toBeGreaterThan(1);
    const waiting = keys.startRepeat("Backspace", { delay: 120 });
    stopHeld();
    const count = sent.length;
    vi.advanceTimersByTime(119);
    expect(sent).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(sent.at(-1)?.[0]).toBe(BACKSPACE);
    waiting();
    const after = sent.length;
    vi.advanceTimersByTime(2000);
    expect(sent).toHaveLength(after);
  });

  it("keeps a held Ctrl down for a drag when a key held through its start lifts", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.keyEvent(97, "KeyA", true);
    const release = keys.holdPointerModifiers();
    keys.keyEvent(97, "KeyA", false);
    expect(sent).toEqual([ctrlDown, [97, "KeyA", true], [97, "KeyA", false]]);
    release();
    expect(sent.at(-1)).toEqual(ctrlUp);
    expect(sent.filter(([keysym]) => keysym === CTRL)).toHaveLength(2);
  });

  it("U01: repeat pauses while the WebSocket has unsent data", () => {
    const { keys, sent, rfb } = keysFixture();
    const socket = { bufferedAmount: 0, addEventListener() {}, removeEventListener() {} };
    Object.assign(rfb, { _sock: { _websocket: socket } });
    keys.startRepeat("ArrowLeft");
    vi.advanceTimersByTime(400);
    expect(sent).toHaveLength(2);
    socket.bufferedAmount = 100;
    vi.advanceTimersByTime(600);
    expect(sent).toHaveLength(2);
    socket.bufferedAmount = 0;
    vi.advanceTimersByTime(60);
    expect(sent).toHaveLength(3);
    keys.stopRepeat();
  });

  it("U01: a stalled link gets at most 3 unanswered keys, and resumes when it answers", () => {
    const { keys, sent, rfb } = keysFixture();
    const answers = new Set<() => void>();
    const socket = {
      bufferedAmount: 0,
      addEventListener: (_type: string, listener: () => void) => answers.add(listener),
      removeEventListener: (_type: string, listener: () => void) => answers.delete(listener),
    };
    Object.assign(rfb, { _sock: { _websocket: socket } });
    keys.startRepeat("Backspace");
    vi.advanceTimersByTime(5000);
    expect(sent).toHaveLength(3);
    for (const answer of [...answers]) answer();
    vi.advanceTimersByTime(60);
    expect(sent).toHaveLength(4);
    keys.stopRepeat();
    expect(answers.size).toBe(0);
  });

  it("does not let a hardware key lift a held Ctrl in the middle of a drag", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.keyEvent(CTRL, "ControlLeft", true);
    keys.keyEvent(CTRL, "ControlLeft", false);
    expect(sent).toEqual([ctrlDown]);
    release();
    expect(sent).toEqual([ctrlDown, ctrlUp]);
  });

  it("lifts a hardware Ctrl that a drag kept down after the key came up", () => {
    const { keys, sent } = keysFixture();
    keys.keyEvent(CTRL, "ControlLeft", true);
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.keyEvent(CTRL, "ControlLeft", false);
    expect(sent).toEqual([ctrlDown]);
    release();
    expect(sent).toEqual([ctrlDown, ctrlUp]);
  });

  it("leaves a hardware Ctrl pressed during a drag down until the person lifts it", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.keyEvent(CTRL, "ControlLeft", true);
    release();
    expect(sent).toEqual([ctrlDown]);
    keys.keyEvent(CTRL, "ControlLeft", false);
    expect(sent).toEqual([ctrlDown, ctrlUp]);
  });

  it("leaves a hardware Ctrl pressed during a chord down until the person lifts it", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.keyEvent(0x61, "KeyA", true);
    keys.keyEvent(CTRL, "ControlLeft", true);
    keys.keyEvent(0x61, "KeyA", false);
    expect(sent).toEqual([ctrlDown, [0x61, "KeyA", true], [0x61, "KeyA", false]]);
    keys.keyEvent(CTRL, "ControlLeft", false);
    expect(sent.at(-1)).toEqual(ctrlUp);
  });

  it.each([
    [
      "the page lets go of every key",
      (keys: ReturnType<typeof createRemoteKeys>) => keys.releaseAll({ keepHeld: true }),
    ],
    [
      "the phone keyboard closes",
      (keys: ReturnType<typeof createRemoteKeys>) => keys.keyboardClosed(),
    ],
  ])("lifts a hardware Ctrl a drag pressed first when %s", (_name, end) => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.keyEvent(CTRL, "ControlLeft", true);
    release();
    end(keys);
    expect(sent).toEqual([ctrlDown, ctrlUp]);
    sent.length = 0;
    keys.tap("Delete");
    expect(sent).toEqual([ctrlDown, [DELETE, "Delete", true], [DELETE, "Delete", false], ctrlUp]);
  });

  it("still lifts a hardware modifier the drag does not hold", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    const release = keys.holdPointerModifiers();
    keys.keyEvent(SHIFT, "ShiftLeft", true);
    keys.keyEvent(SHIFT, "ShiftLeft", false);
    expect(sent).toEqual([ctrlDown, shiftDown, shiftUp]);
    release();
  });

  it("runs every interrupt and lifts everything when one interrupt throws", () => {
    const { keys, sent } = keysFixture();
    keys.toggleModifier("Control");
    keys.holdPointerModifiers(() => {
      throw new Error("no canvas");
    });
    const second = vi.fn();
    keys.holdPointerModifiers(second);
    expect(() => keys.releaseAll()).toThrow("no canvas");
    expect(second).toHaveBeenCalledOnce();
    expect(sent).toEqual([ctrlDown, ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(false);
  });

  it("never sends input from a view-only session", () => {
    const { keys, sent } = keysFixture(true);
    const fn = vi.fn();
    keys.toggleModifier("Control");
    keys.tap("Escape");
    keys.startRepeat("ArrowLeft");
    keys.applyToTap(97, undefined);
    keys.keyEvent(97, "KeyA", true);
    keys.withPointerModifiers(fn, { shift: true });
    keys.releaseAll();
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([]);
    expect(fn).not.toHaveBeenCalled();
    expect(keys.modifierHeld("Control")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

function bridgeFixture(options: { nativeKeys?: boolean } = {}) {
  const listeners = new Map<string, (event: Record<string, unknown>) => void>();
  const rfbListeners = new Map<string, () => void>();
  const windowListeners = new Map<string, () => void>();
  const barListeners = new Map<string, (event: Record<string, unknown>) => void>();
  const sent: SentKey[] = [];
  const rfb = {
    viewOnly: false,
    focusOnClick: true,
    sendKey: (keysym: number, code?: string, down?: boolean) => {
      sent.push([keysym, code, down]);
    },
    addEventListener: (type: string, listener: () => void) => rfbListeners.set(type, listener),
    removeEventListener: (type: string) => rfbListeners.delete(type),
  };
  const keys = createRemoteKeys(rfb);
  const control = { getAttribute: (name: string) => (name === "data-key" ? "Control" : null) };
  const arrow = {
    getAttribute: (name: string) => (name === "data-key" ? "ArrowLeft" : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 50, bottom: 50 }),
  };
  const keyBar = {
    hidden: true,
    scrollHeight: 0,
    clientHeight: 0,
    contains: (target: unknown) => target === control || target === arrow,
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) =>
      barListeners.set(type, listener),
    removeEventListener: () => {},
  };
  let value = "";
  const input = {
    get value() {
      return value;
    },
    set value(next: string) {
      value = next;
      this.selectionStart = next.length;
      this.selectionEnd = next.length;
    },
    selectionStart: 0 as number | null,
    selectionEnd: 0 as number | null,
    setAttribute: () => {},
    removeAttribute: () => {},
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) =>
      listeners.set(type, listener),
    removeEventListener: (type: string) => listeners.delete(type),
    focus: () => {},
    blur: () => listeners.get("blur")?.({}),
    setSelectionRange() {},
  };
  const buttonListeners = new Map<string, (event: Record<string, unknown>) => void>();
  const button = {
    hidden: true,
    parentElement: { contains: () => false },
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) =>
      buttonListeners.set(type, listener),
    removeEventListener: () => {},
    setAttribute: () => {},
    classList: { toggle: () => {} },
    contains: () => false,
  };
  const documentTarget = {
    activeElement: input as unknown,
    visibilityState: "visible",
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) =>
      listeners.set(`document:${type}`, listener),
    removeEventListener: (type: string) => listeners.delete(`document:${type}`),
    documentElement: {
      style: { setProperty: () => {}, removeProperty: () => {} },
      classList: { toggle: () => {}, remove: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  };
  const windowTarget: {
    __rakazoNativeKeys: boolean;
    addEventListener: (type: string, listener: () => void) => void;
    removeEventListener: (type: string) => void;
    rakazoComputerKeyboard?: { run: (command: Record<string, unknown>) => void };
  } = {
    __rakazoNativeKeys: options.nativeKeys === true,
    addEventListener: (type, listener) => windowListeners.set(type, listener),
    removeEventListener: (type) => windowListeners.delete(type),
  };
  class Keyboard {
    onkeyevent = null;
    grab() {}
    ungrab() {}
  }
  const onKeyboardChange = vi.fn();
  const onKeyboardToggle = vi.fn();
  const detach = attachMobileKeyboard(rfb, {
    button,
    input,
    keyBar,
    keys,
    Keyboard,
    backspaceKeysym: BACKSPACE,
    lookupKeysym: (codePoint: number) => codePoint,
    onKeyboardChange,
    onKeyboardToggle,
    documentTarget,
    windowTarget,
  });
  const type = (next: string, event: Record<string, unknown> = {}) => {
    input.value = next;
    listeners.get("input")?.({ target: input, inputType: "insertText", ...event });
  };
  const press = (target: unknown, pointerId = 1) =>
    barListeners.get("pointerdown")?.({
      type: "pointerdown",
      pointerId,
      pointerType: "touch",
      target,
      preventDefault() {},
    });
  const lift = (target: unknown, pointerId = 1, fingersLeftOnKey = 0) => {
    listeners.get("document:pointerup")?.({ type: "pointerup", pointerId, pointerType: "touch" });
    barListeners.get("touchend")?.({
      target,
      targetTouches: Array.from({ length: fingersLeftOnKey }, () => ({})),
      cancelable: true,
      preventDefault() {},
    });
  };
  return {
    keys,
    sent,
    input,
    keyBar,
    documentTarget,
    onKeyboardChange,
    onKeyboardToggle,
    buttonListeners,
    listeners,
    rfbListeners,
    windowListeners,
    barListeners,
    control,
    arrow,
    windowTarget,
    detach,
    type,
    press,
    lift,
  };
}

describe("keyboard bridge through the remote keys", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves held modifiers out of an autocorrect replacement", () => {
    const { keys, sent, input, type } = bridgeFixture();
    const seed = input.value;
    type(`${seed}teh`);
    keys.toggleModifier("Control");
    sent.length = 0;
    type(`${seed}the`, { inputType: "insertReplacementText" });
    expect(sent).toEqual([
      [BACKSPACE, "Backspace", undefined],
      [BACKSPACE, "Backspace", undefined],
      [104, undefined, undefined],
      [101, undefined, undefined],
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("leaves held modifiers out of a deletion made while composing", () => {
    const { keys, sent, input, type, listeners } = bridgeFixture();
    const seed = input.value;
    type(`${seed}ab`);
    keys.toggleModifier("Control");
    sent.length = 0;
    listeners.get("compositionstart")?.({});
    type(`${seed}a`, { inputType: "deleteContentBackward", isComposing: true });
    expect(sent).toEqual([[BACKSPACE, "Backspace", undefined]]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("leaves held modifiers out of the native backspace command", () => {
    const { keys, sent, windowTarget } = bridgeFixture();
    keys.toggleModifier("Control");
    windowTarget.rakazoComputerKeyboard?.run({ type: "backspace", count: 2 });
    expect(sent).toEqual([
      [BACKSPACE, "Backspace", undefined],
      [BACKSPACE, "Backspace", undefined],
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("leaves held modifiers out of multi-character text", () => {
    const { keys, sent, windowTarget } = bridgeFixture();
    keys.toggleModifier("Control");
    windowTarget.rakazoComputerKeyboard?.run({ type: "text", text: "ab" });
    expect(sent).toEqual([
      [97, undefined, undefined],
      [98, undefined, undefined],
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("applies held modifiers to each newly typed character, including while composing", () => {
    const { keys, sent, input, type } = bridgeFixture();
    keys.toggleModifier("Control");
    type(`${input.value}c`, { inputType: "insertCompositionText", isComposing: true });
    expect(sent).toEqual([ctrlDown, [99, undefined, true], [99, undefined, false], ctrlUp]);
    sent.length = 0;
    type(`${input.value}v`);
    expect(sent).toEqual([ctrlDown, [118, undefined, true], [118, undefined, false], ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("types a capital with a held Shift, from the field and from the native app", () => {
    const { keys, sent, input, type, windowTarget } = bridgeFixture();
    keys.toggleModifier("Shift");
    type(`${input.value}a`);
    windowTarget.rakazoComputerKeyboard?.run({ type: "char", text: "b" });
    expect(sent).toEqual([
      shiftDown,
      [0x41, undefined, true],
      [0x41, undefined, false],
      shiftUp,
      shiftDown,
      [0x42, undefined, true],
      [0x42, undefined, false],
      shiftUp,
    ]);
  });

  it("runs every key by name, and no modifier, through the native command", () => {
    const { sent, windowTarget } = bridgeFixture();
    const run = windowTarget.rakazoComputerKeyboard?.run;
    run?.({ type: "key", name: "F5" });
    run?.({ type: "key", name: "Control" });
    run?.({ type: "key", name: "constructor" });
    run?.({ type: "key", name: "Home", control: true });
    expect(sent).toEqual([
      [0xffc2, "F5", undefined],
      ctrlDown,
      [0xff50, "Home", true],
      [0xff50, "Home", false],
      ctrlUp,
    ]);
  });

  it("repeats a held arrow on the key bar and sends no extra tap at lift", () => {
    const { sent, arrow, press, lift } = bridgeFixture();
    press(arrow);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(460);
    expect(sent).toHaveLength(3);
    lift(arrow);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(3);
  });

  it("sends one tap per quick press of a repeating key", () => {
    const { sent, arrow, press, lift } = bridgeFixture();
    press(arrow);
    lift(arrow);
    vi.advanceTimersByTime(100);
    press(arrow);
    lift(arrow);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
  });

  it("ignores another finger's lift while a key is held, and sends nothing extra", () => {
    const { sent, arrow, listeners, press, lift } = bridgeFixture();
    press(arrow, 7);
    vi.advanceTimersByTime(460);
    expect(sent).toHaveLength(3);
    listeners.get("document:pointerup")?.({ type: "pointerup", pointerId: 9 });
    listeners.get("document:pointercancel")?.({ type: "pointercancel", pointerId: 9 });
    vi.advanceTimersByTime(120);
    expect(sent).toHaveLength(5);
    lift(arrow, 7);
    const count = sent.length;
    vi.advanceTimersByTime(2000);
    expect(sent).toHaveLength(count);
  });

  it("sends no extra key when a held finger lifts long after its repeat was stopped", () => {
    const { keys, sent, arrow, press, lift } = bridgeFixture();
    press(arrow, 7);
    keys.stopRepeat();
    vi.advanceTimersByTime(2000);
    const count = sent.length;
    lift(arrow, 7);
    expect(sent).toHaveLength(count);
  });

  it("sends a later press normally after a press that was cancelled", () => {
    const { sent, arrow, listeners, press, lift } = bridgeFixture();
    press(arrow, 7);
    listeners.get("document:pointercancel")?.({ type: "pointercancel", pointerId: 7 });
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);
    press(arrow, 8);
    lift(arrow, 8);
    expect(sent).toHaveLength(2);
  });

  it("taps once on a click after a mouse press released off its key", () => {
    const { sent, arrow, barListeners, listeners, press } = bridgeFixture();
    press(arrow, 1);
    listeners.get("document:pointerup")?.({
      type: "pointerup",
      pointerId: 1,
      pointerType: "mouse",
      target: {},
    });
    expect(sent).toHaveLength(1);
    barListeners.get("click")?.({ target: arrow, preventDefault() {} });
    expect(sent).toHaveLength(2);
  });

  it("still taps a repeating key activated by a click with no press", () => {
    const { sent, arrow, barListeners } = bridgeFixture();
    barListeners.get("click")?.({ target: arrow, preventDefault() {} });
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
  });

  it.each(["window blur", "disconnect", "detach"])(
    "stops repeat on %s, and lets go of held modifiers unless only the frame lost focus",
    (trigger) => {
      const fixture = bridgeFixture();
      const { keys, sent, arrow, press } = fixture;
      keys.toggleModifier("Control");
      press(arrow);
      if (trigger === "window blur") fixture.windowListeners.get("blur")?.();
      if (trigger === "disconnect") fixture.rfbListeners.get("disconnect")?.();
      if (trigger === "detach") fixture.detach();
      // A tap in the app around the frame, such as on its More, blurs the frame's window.
      expect(keys.modifierHeld("Control")).toBe(trigger === "window blur");
      const count = sent.length;
      vi.advanceTimersByTime(1000);
      expect(sent).toHaveLength(count);
    },
  );

  it("removes its blur and disconnect listeners on detach", () => {
    const { windowListeners, rfbListeners, detach } = bridgeFixture();
    expect(windowListeners.has("blur")).toBe(true);
    expect(rfbListeners.has("disconnect")).toBe(true);
    detach();
    expect(windowListeners.has("blur")).toBe(false);
    expect(rfbListeners.has("disconnect")).toBe(false);
  });

  it("M01: an autocorrect replacement neither uses nor lets go of a held Ctrl", () => {
    const { keys, sent, windowTarget } = bridgeFixture();
    keys.toggleModifier("Control");
    windowTarget.rakazoComputerKeyboard?.run({ type: "backspace", count: 1 });
    windowTarget.rakazoComputerKeyboard?.run({ type: "text", text: "e", replacement: true });
    expect(sent).toEqual([
      [BACKSPACE, "Backspace", undefined],
      [101, undefined, undefined],
    ]);
    expect(keys.modifierHeld("Control")).toBe(true);
  });

  it("R19: closing the phone keyboard keeps held modifiers", () => {
    const { input, keys, sent } = bridgeFixture();
    keys.toggleModifier("Control");
    keys.toggleModifier("Alt");
    input.blur();
    expect(keys.modifierHeld("Control")).toBe(true);
    expect(keys.modifierHeld("Alt")).toBe(true);
    expect(sent).toEqual([]);
  });

  it("R19: closing the phone keyboard does not end a plain drag", () => {
    const { input, keys, sent } = bridgeFixture();
    keys.toggleModifier("Control");
    const interrupted = vi.fn();
    const release = keys.holdPointerModifiers(interrupted);
    input.blur();
    expect(interrupted).not.toHaveBeenCalled();
    expect(sent).toEqual([ctrlDown]);
    release();
    expect(sent).toEqual([ctrlDown, ctrlUp]);
  });

  it("R19: a real window blur still ends a drag and lifts its keys, and Ctrl stays held", () => {
    const { keys, sent, windowListeners } = bridgeFixture();
    keys.toggleModifier("Control");
    const interrupted = vi.fn();
    keys.holdPointerModifiers(interrupted);
    windowListeners.get("blur")?.();
    expect(interrupted).toHaveBeenCalledOnce();
    expect(sent).toEqual([ctrlDown, ctrlUp]);
    expect(keys.modifierHeld("Control")).toBe(true);
    // Held, not down: the next key goes with Ctrl around it.
    sent.length = 0;
    keys.applyToTap(0x61);
    expect(sent).toEqual([ctrlDown, [0x61, undefined, true], [0x61, undefined, false], ctrlUp]);
  });

  it("R19: closing the phone keyboard stops a held repeat", () => {
    const { arrow, input, press, sent } = bridgeFixture();
    press(arrow);
    input.blur();
    const count = sent.length;
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(count);
  });

  it("R19: the native keyboard's close command behaves like the field closing", () => {
    const { keys, windowTarget } = bridgeFixture();
    keys.toggleModifier("Control");
    keys.toggleModifier("Alt");
    windowTarget.rakazoComputerKeyboard?.run({ type: "keyboard", open: false });
    expect(keys.modifierHeld("Control")).toBe(true);
    expect(keys.modifierHeld("Alt")).toBe(true);
  });

  it("V08: reports the field opening and closing, starting closed on the web", () => {
    const { input, listeners, onKeyboardChange } = bridgeFixture();
    expect(onKeyboardChange.mock.calls).toEqual([[false]]);
    listeners.get("focus")?.({});
    input.blur();
    expect(onKeyboardChange.mock.calls).toEqual([[false], [true], [false]]);
  });

  it("V08: does not report the field refocusing itself after being emptied", () => {
    const { listeners, onKeyboardChange, type } = bridgeFixture();
    listeners.get("focus")?.({});
    onKeyboardChange.mockClear();
    type("", { inputType: "deleteContentBackward" });
    expect(onKeyboardChange).not.toHaveBeenCalled();
  });

  it("V08: in the native app, only the app's own command reports the keyboard", () => {
    const { onKeyboardChange, windowTarget } = bridgeFixture({ nativeKeys: true });
    expect(onKeyboardChange).not.toHaveBeenCalled();
    windowTarget.rakazoComputerKeyboard?.run({ type: "keyboard", open: true });
    windowTarget.rakazoComputerKeyboard?.run({ type: "keyboard", open: false });
    windowTarget.rakazoComputerKeyboard?.run({ type: "keyboard", open: "yes" });
    expect(onKeyboardChange.mock.calls).toEqual([[true], [false]]);
  });

  it("U01: sliding off a held key stops its repeat and sends no extra tap", () => {
    const { arrow, lift, listeners, press, sent } = bridgeFixture();
    press(arrow, 7);
    vi.advanceTimersByTime(460);
    expect(sent).toHaveLength(3);
    listeners.get("document:pointermove")?.({ pointerId: 7, clientX: 25, clientY: 25 });
    vi.advanceTimersByTime(120);
    expect(sent).toHaveLength(5);
    listeners.get("document:pointermove")?.({ pointerId: 7, clientX: 500, clientY: 25 });
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(5);
    lift(arrow, 7);
    expect(sent).toHaveLength(5);
  });

  it("U01: hiding the page stops a held repeat and releases the keys", () => {
    const { arrow, documentTarget, keys, listeners, press, sent } = bridgeFixture();
    keys.toggleModifier("Control");
    press(arrow);
    documentTarget.visibilityState = "hidden";
    listeners.get("document:visibilitychange")?.({});
    expect(keys.modifierHeld("Control")).toBe(false);
    const count = sent.length;
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(count);
  });

  it("R21: a swipe that scrolls the Keys panel presses no key", () => {
    const { arrow, barListeners, keyBar, listeners, press, sent } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    const start = { type: "touchstart", target: arrow, preventDefault: vi.fn() };
    barListeners.get("touchstart")?.(start);
    expect(start.preventDefault).not.toHaveBeenCalled();
    press(arrow, 7);
    expect(sent).toEqual([]);
    listeners.get("document:pointercancel")?.({ type: "pointercancel", pointerId: 7 });
    barListeners.get("touchend")?.({ target: arrow, cancelable: false, preventDefault() {} });
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([]);
  });

  it("R21: a quick tap on a key in a scrolling panel sends it once", () => {
    const { arrow, keyBar, lift, press, sent } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 7);
    lift(arrow, 7);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
  });

  it("R21: a key held still in a scrolling panel starts repeating", () => {
    const { arrow, keyBar, lift, press, sent } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 7);
    vi.advanceTimersByTime(150);
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(400);
    expect(sent).toHaveLength(2);
    lift(arrow, 7);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
  });

  it.each([
    "window blur",
    "hidden page",
    "keyboard close",
    "native keyboard close",
    "panel close, layout move or rotation",
  ])("U01: %s during the start delay cancels the press, with no repeat or tap", (trigger) => {
    const fixture = bridgeFixture();
    const { arrow, documentTarget, input, keyBar, keys, lift, listeners, press, sent } = fixture;
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 7);
    vi.advanceTimersByTime(50);
    if (trigger === "window blur") fixture.windowListeners.get("blur")?.();
    if (trigger === "hidden page") {
      documentTarget.visibilityState = "hidden";
      listeners.get("document:visibilitychange")?.({});
    }
    if (trigger === "keyboard close") input.blur();
    if (trigger === "native keyboard close") {
      fixture.windowTarget.rakazoComputerKeyboard?.run({ type: "keyboard", open: false });
    }
    // The dock calls this when the panel closes, its layout moves or the phone rotates.
    if (trigger.startsWith("panel")) keys.stopRepeat();
    vi.advanceTimersByTime(1500);
    expect(sent).toEqual([]);
    lift(arrow, 7);
    vi.advanceTimersByTime(1500);
    expect(sent).toEqual([]);
  });

  it("U01: a press cancelled during its delay does not swallow the next tap", () => {
    const { arrow, keyBar, keys, lift, press, sent } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 7);
    keys.stopRepeat();
    press(arrow, 8);
    lift(arrow, 8);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
  });

  it("U01: one finger's lift leaves another finger's waiting press alone", () => {
    const { arrow, keyBar, lift, press, sent } = bridgeFixture();
    press(arrow, 7);
    expect(sent).toHaveLength(1);
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 8);
    lift(arrow, 7, 1);
    vi.advanceTimersByTime(150);
    expect(sent).toHaveLength(2);
  });

  it("U01: a touchend with its pointerup lost drops the waiting press and taps once", () => {
    const { arrow, barListeners, keyBar, press, sent } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 7);
    vi.advanceTimersByTime(40);
    barListeners.get("touchend")?.({
      target: arrow,
      targetTouches: [],
      cancelable: true,
      preventDefault() {},
    });
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
    vi.advanceTimersByTime(1500);
    expect(sent).toEqual([[LEFT, "ArrowLeft", undefined]]);
  });

  it("U01: a touchend on another key leaves the waiting press alone", () => {
    const { arrow, barListeners, control, keyBar, press, sent } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(arrow, 7);
    barListeners.get("touchend")?.({
      target: control,
      targetTouches: [],
      cancelable: true,
      preventDefault() {},
    });
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(150);
    expect(sent.some((entry) => entry[1] === "ArrowLeft")).toBe(true);
  });

  it("test 12: the Keyboard button guards the stage on its touch and click paths", () => {
    const { buttonListeners, onKeyboardToggle } = bridgeFixture();
    buttonListeners.get("touchend")?.({ cancelable: true, preventDefault() {} });
    expect(onKeyboardToggle).toHaveBeenCalledOnce();
    // The click a touch synthesizes is the same press.
    buttonListeners.get("click")?.({});
    expect(onKeyboardToggle).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1000);
    buttonListeners.get("click")?.({});
    expect(onKeyboardToggle).toHaveBeenCalledTimes(2);
  });

  it("R21: a swipe starting on a key that does not repeat presses nothing", () => {
    const { barListeners, control, keyBar, keys, listeners, press } = bridgeFixture();
    keyBar.scrollHeight = 400;
    keyBar.clientHeight = 200;
    press(control, 7);
    listeners.get("document:pointercancel")?.({ type: "pointercancel", pointerId: 7 });
    barListeners.get("touchend")?.({ target: control, cancelable: false, preventDefault() {} });
    expect(keys.modifierHeld("Control")).toBe(false);
  });

  it("test 9: typing still arrives after Backspace empties the field", () => {
    const { input, sent, type } = bridgeFixture();
    type("", { inputType: "deleteContentBackward" });
    expect(sent).toHaveLength(99);
    sent.length = 0;
    type(`${input.value}a`);
    expect(sent).toEqual([[97, undefined, undefined]]);
  });

  it("keeps a held modifier when the field refocuses itself after being emptied", () => {
    const { keys, input, type } = bridgeFixture();
    keys.toggleModifier("Control");
    type("", { inputType: "deleteContentBackward" });
    expect(input.value.length).toBeGreaterThan(0);
    expect(keys.modifierHeld("Control")).toBe(true);
  });
});

describe("keys around a paste", () => {
  it("C05: lifts what is down for the chord, then restores it, and keeps held modifiers", () => {
    const sent: Array<[number, string | undefined, boolean | undefined]> = [];
    const keys = createRemoteKeys({
      viewOnly: false,
      sendKey: (keysym: number, code?: string, down?: boolean) => {
        sent.push([keysym, code, down]);
      },
    });
    keys.keyEvent(0xffe3, "ControlLeft", true);
    keys.toggleModifier("Alt");
    keys.toggleModifier("Shift");
    sent.length = 0;
    keys.withoutModifiers(() => sent.push([0xff63, "Insert", undefined]));
    expect(sent).toEqual([
      [0xffe3, "ControlLeft", false],
      [0xff63, "Insert", undefined],
      [0xffe3, "ControlLeft", true],
    ]);
    expect(keys.modifierHeld("Alt")).toBe(true);
    expect(keys.modifierHeld("Shift")).toBe(true);
  });

  it("sends nothing around a paste from a view-only session", () => {
    const sendKey = vi.fn();
    const fn = vi.fn();
    createRemoteKeys({ viewOnly: true, sendKey }).withoutModifiers(fn);
    expect(fn).not.toHaveBeenCalled();
    expect(sendKey).not.toHaveBeenCalled();
  });
});

describe("remote keys packaging", () => {
  const root = path.resolve(import.meta.dirname, "../../computer");
  const read = (name: string) => readFileSync(path.join(root, name), "utf8");

  it("ships in the computer image", () => {
    expect(read("Dockerfile")).toMatch(
      /COPY --chmod=644 remote-keys\.js \/usr\/share\/novnc\/remote-keys\.js/,
    );
    expect(read("start.sh")).toMatch(/\$NOVNC_ROOT\/remote-keys\.js/);
    expect(COMPUTER_IMAGE_CONTEXT_FILES).toContain("remote-keys.js");
  });

  it("puts the shortcut row right after the modifiers, each key labelled", () => {
    const bar = read("embed.html").match(/<div id="mobile-key-bar"[\s\S]*?<\/div>/)?.[0] ?? "";
    const names = [...bar.matchAll(/data-key="([^"]+)"/g)].map((match) => match[1] ?? "");
    for (const name of names) {
      expect(Object.hasOwn(REMOTE_KEYS, name) || Object.hasOwn(REMOTE_SHORTCUTS, name), name).toBe(
        true,
      );
    }
    // The computers are Linux ones, so the row has their shortcuts and no Win button.
    const row = ["Control", "Alt", "Shift", "Super", ...shortcutsFor("linux")];
    expect(names.slice(0, row.length)).toEqual(row);
    expect(names).not.toContain("Win");
    // The Super modifier is the key printed Win on a PC keyboard.
    expect(bar).toContain(
      '<button type="button" data-key="Super" aria-pressed="false">Win</button>',
    );
    for (const name of shortcutsFor("linux")) {
      expect(bar).toMatch(
        new RegExp(`<button type="button" data-key="${name}" aria-label="[^"]+">`),
      );
    }
  });

  it("gives the trackpad the shared modifiers in the embed", () => {
    const embed = read("embed.html");
    expect(embed).toMatch(/from "\.\/remote-keys\.js"/);
    expect(embed).toMatch(/attachMobileKeyboard\(rfb, \{[\s\S]*?\bkeys,/);
    expect(embed).toMatch(
      /attachRemoteTrackpad\(rfb, \{[\s\S]*?modifiers: keys\.withPointerModifiers/,
    );
    expect(embed).toMatch(
      /attachRemoteTrackpad\(rfb, \{[\s\S]*?holdModifiers: keys\.holdPointerModifiers/,
    );
    expect(embed).toMatch(
      /attachRemoteTrackpad\(rfb, \{[\s\S]*?scrollModifiers: keys\.startPointerGesture/,
    );
  });

  it("R19: a keyboard close seen only by height reaches the keys", () => {
    expect(read("embed.html")).toMatch(
      /createRemoteView\(\{[\s\S]*?onKeyboardClosed: \(\) => keys\?\.keyboardClosed\(\)/,
    );
  });

  it("test 12: the Keyboard button guards the stage in the embed", () => {
    expect(read("embed.html")).toMatch(
      /attachMobileKeyboard\(rfb, \{[\s\S]*?onKeyboardToggle: \(\) => trackpad\?\.suppressTaps\(\)/,
    );
  });
});
