import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { readMiniChatPreferences, writeMiniChatPreference } from "./preferences.js";

it("defaults to manual chat, respects the old switch and saves preview consent separately", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "rakazo-menu-"));
  try {
    const manual = { enabled: true, previews: false };
    expect(await readMiniChatPreferences(dir)).toEqual(manual);
    const legacy = path.join(dir, "menu-bar-chat.txt");
    await writeFile(legacy, "off");
    expect(await readMiniChatPreferences(dir)).toEqual({ enabled: false, previews: false });
    await writeFile(legacy, "on");
    expect(await readMiniChatPreferences(dir)).toEqual(manual);
    await writeMiniChatPreference(dir, "previews", true);
    await writeMiniChatPreference(dir, "enabled", false);
    expect(await readMiniChatPreferences(dir)).toEqual({ enabled: false, previews: true });
    await writeMiniChatPreference(dir, "enabled", true);
    expect(await readMiniChatPreferences(dir)).toEqual({ enabled: true, previews: true });
    await writeMiniChatPreference(dir, "previews", false);
    expect(await readMiniChatPreferences(dir)).toEqual(manual);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
