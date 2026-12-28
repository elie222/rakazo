import assert from "node:assert/strict";
import type { VoiceCredential } from "@rakazo/contracts";
import { rpc } from "../screenshots/ios-screenshot-seed.js";
import type { AccessDriver } from "./access.js";

export async function verifyVoice(
  { wait, has, shot, click, shown }: AccessDriver,
  apiUrl: string,
  headers: Record<string, string>,
) {
  const saved = () =>
    rpc<VoiceCredential[]>(apiUrl, headers, "voice/credentials", { scope: "account" });
  assert.equal((await saved())[0]?.provider, "scripted");
  await wait("sign in", () => has("Sign in with demo account"));
  await click("Sign in with demo account", () => has("Account menu"));
  await click("Account menu", () => has("Settings"));
  await click("Settings", () => has("Voice"));
  await click("Voice", () => shown("Scripted"));
  await shot("voice-settings");
  await click("Scripted", () => has("Choose voice") && has("Disconnect"));
  await click("Choose voice", () => has("Scripted") && has("Back"));
  await shot("voice-picker");
  await click("Scripted", () => has("Choose voice") && has("Disconnect"));
  await click("Back", () => has("This Space"));
  await click("This Space", () => has("Scripted") && has("Account"));
  await click("Scripted", () => has("Choose voice") && !has("Disconnect"));
  await click("Choose voice", () => has("Scripted") && has("Back"));
  await click("Scripted", () => has("Choose voice"));
  const space = await rpc<VoiceCredential[]>(apiUrl, headers, "voice/credentials", {
    scope: "space",
  });
  assert(space[0]?.isDefault && space[0].voiceId);
  assert((await saved())[0]?.isDefault);
  await click("Back", () => has("Account"));
  await click("Account", () => has("Scripted"));
  await click("Scripted", () => has("Disconnect"));
  await click("Close settings", () => has("Writer"));
  await click("Writer", () => shown("three headlines") && has("Message options"));
  const read = async () => {
    await click("Message options", () => has("Read aloud"));
    await click("Read aloud", () => has("Stop reading") && shown("Reading aloud"));
  };
  await read();
  await shot("read-aloud");
  await click("Stop reading", () => !has("Stop reading"));
  await read();
  await click("Dictate", () => !has("Stop reading") && has("Cancel dictation"));
  await click("Cancel dictation", () => has("Dictate"));
  await read();
  await click("Scout", () => !has("Stop reading") && has("Account menu"));
  await click("Account menu", () => has("Settings"));
  await click("Settings", () => has("Voice"));
  await click("Voice", () => has("Scripted"));
  await click("Scripted", () => has("Disconnect"));
  await click("Disconnect", () => has("Cancel"));
  await shot("voice-disconnect");
  await click("Cancel", () => has("Choose voice"));
  assert.equal((await saved()).length, 1);
  await click("Disconnect", () => has("Cancel"));
  await click(
    "Disconnect",
    () => has("Back") && !has("Cancel") && !has("Disconnect") && !shown("Saving…"),
  );
  assert.deepEqual(await saved(), []);
}
