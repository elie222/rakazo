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

export async function verifyLiveCall(
  { wait, has, shot, click, shown, send }: AccessDriver,
  frame: () => { draft: string; connected: boolean; labels: string[]; transcript: string[] },
  type: (text: string) => Promise<void>,
) {
  await wait("sign in", () => has("Sign in with demo account"));
  await click("Sign in with demo account", () => has("Scout") && frame().connected);
  await click("Scout", () => shown("Message Scout") && frame().connected);
  await type("Unsent draft");
  const turns = process.argv.includes("--turn-call");
  await click("Start call", () => has("Allow voice sharing"));
  await shot("call-permission");
  await click("Cancel", () => !has("Allow voice sharing"));
  for (const appearance of ["light", "dark"]) {
    if (appearance === "dark") {
      await click("Account menu", () => has("Switch appearance"));
      await click("Switch appearance", () => !has("Sign out"));
    }
    await click("Start call", () => has("Allow voice sharing"));
    if (turns) {
      send({ fallback: true });
      await wait("offer", () => has("Start turn-based call"));
      await shot(`turn-consent-${appearance}`);
      await click(
        "Start turn-based call",
        () => shown("Listening…") && frame().labels.includes("Which trail follows the river?"),
      );
      await shot(`turn-listening-${appearance}`);
      await wait(
        "spoken reply",
        () =>
          frame().transcript.some((text) => text.includes("Which trail follows")) &&
          shown("Listening…") &&
          frame()
            .labels.slice(-6)
            .some((text) => text.includes("on it.")),
      );
      await click("Mute", () => has("Unmute"));
      await shot(`turn-reply-${appearance}`);
    } else {
      await click("Allow voice sharing", () => has("Mute") && shown("two trails"));
      await shot(`call-listening-${appearance}`);
      await click("Mute", () => has("Unmute"));
      send({ field: "call", text: "About three miles." });
      await wait("call input", () => has("Send to call"));
      await click("Send to call", () => shown("picnic spot"));
      await shot(`call-muted-${appearance}`);
      await click("Unmute", () => has("Mute"));
    }
    await click("End call", () => !has("End call"));
    assert.equal(frame().draft, "Unsent draft");
  }
}

export async function verifyIncomingCall({ wait, has, click, shown, shot, send }: AccessDriver) {
  await wait("sign in", () => has("Sign in with demo account"));
  await click("Sign in with demo account", () => has("Answer") && has("Decline"));
  await shot("incoming-call");
  await click(
    "Decline",
    () => has("Answer") && shown("The weekend walking guide") && shown("Declined call"),
  );
  await click("Answer", () => has("Start turn-based call"));
  await shot("incoming-join");
  await click("Start turn-based call", () => shown("Microphone muted") && shown("quieter path"));
  await shot("incoming-muted");
  send({ field: "call", text: "Yes, please send the directions." });
  await wait("typed turn", () => has("Send to call"));
  await click("Send to call", () => shown("Microphone muted") && shown("on it."));
  await click("End call", () => has("Show transcript") && !has("End call"));
  await shot("incoming-card");
  await click("Show transcript", () => shown("quieter path") && shown("Yes, please send"));
  await shot("incoming-transcript");
  await click("Hide transcript", () => !shown("quieter path"));
  await click("Account menu", () => has("Switch appearance"));
  await click("Switch appearance", () => !has("Sign out"));
  await shot("incoming-card-dark");
  await click("Show transcript", () => shown("quieter path"));
  await shot("incoming-transcript-dark");
}
