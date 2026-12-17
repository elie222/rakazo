import { describe, expect, it } from "vitest";
import { bindLines } from "./PointAskSettings";
import { acceleratorFromKey } from "./PointShortcut";

const key = (
  code: string,
  mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>>,
) => ({
  code,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...mods,
});

describe("acceleratorFromKey", () => {
  it("turns a chord into an Electron accelerator", () => {
    expect(acceleratorFromKey(key("Space", { ctrlKey: true, altKey: true }), false)).toBe(
      "Control+Alt+Space",
    );
    expect(acceleratorFromKey(key("KeyP", { metaKey: true, shiftKey: true }), true)).toBe(
      "Command+Shift+P",
    );
  });

  it("waits for a real key with a modifier", () => {
    expect(acceleratorFromKey(key("ControlLeft", { ctrlKey: true }), false)).toBeNull();
    expect(acceleratorFromKey(key("KeyA", { shiftKey: true }), false)).toBeNull();
  });
});

const LUA =
  'hl.bind("CTRL + ALT + SPACE", function() local f = rakazo_point and io.open("/proc/" .. rakazo_point .. "/stat") if f then f:close() hl.dispatch(hl.dsp.event("rakazo:point-ask")) else hl.dispatch(hl.dsp.exec_cmd(%s)) end end)';

describe("bindLines", () => {
  it("quotes the launch command as a Lua string", () => {
    const [lua] = bindLines("Control+Alt+Space", `'/opt/a"b\\c' --point-ask`);
    expect(lua?.line).toBe(LUA.replace("%s", `"'/opt/a\\"b\\\\c' --point-ask"`));
  });
});
