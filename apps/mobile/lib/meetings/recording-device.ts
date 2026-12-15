import { t } from "@lingui/core/macro";
import type { MeetingBot, MeetingDevice } from "@rakazo/chat-ui/in-person-meeting";
import { VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { RecordingStore } from "@rakazo/core";
import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { captureApiRequestContext, currentApiBase } from "../api/api";
import { loadVerifiedScope } from "../api/session";
import { captureSessionScope, verifiedScope } from "../api/verified-scope";
import { startCallBackground, stopCallBackground } from "../calls/call-background";
import { currentForeground } from "../platform/app-foreground";
import { bytesToBase64 } from "../voice/voice";
import { microphonePermission, transcribeClip } from "../voice/voice-clip";

type MeetingAudio = {
  startMeeting(uri: string, sampleRate: number): Promise<void>;
  stopMeeting(uri: string): Promise<void>;
  addListener(
    event: "onMeetingBlock",
    listener: (block: { uri: string; index: number }) => void,
  ): { remove(): void };
  addListener(
    event: "onMeetingError",
    listener: (error: { uri: string }) => void,
  ): { remove(): void };
};

function files(root: Directory): RecordingStore {
  const folder = (id: string) => new Directory(root, id);
  const audio = (id: string, index: number) => new File(folder(id), `${index}.pcm`);
  const caption = (id: string, index: number) => new File(folder(id), `${index}.txt`);
  async function commit(file: File, data: string | Uint8Array) {
    const temporary = new File(`${file.uri}.partial`);
    await temporary.write(data);
    await temporary.move(file);
  }
  return {
    async list() {
      if (!root.exists) return [];
      const result = [];
      for (const entry of root.list()) {
        if (!(entry instanceof Directory)) continue;
        const meta = new File(entry, "meeting.json");
        if (!meta.exists) continue;
        const { started, threadId } = JSON.parse(await meta.text());
        result.push({ id: entry.name, started, threadId });
      }
      return result;
    },
    async create(record) {
      const dir = folder(record.id);
      dir.create({ intermediates: true });
      await commit(new File(dir, "meeting.json"), JSON.stringify(record));
    },
    async sizes(id) {
      const blocks = folder(id)
        .list()
        .filter((item): item is File => item instanceof File && item.name.endsWith(".pcm"));
      return blocks
        .sort((a, b) => parseInt(a.name, 10) - parseInt(b.name, 10))
        .map((file, index) => {
          if (file.name !== `${index}.pcm` || !file.size) throw new Error("Missing audio block");
          return file.size;
        });
    },
    append: (id, index, pcm) => commit(audio(id, index), pcm),
    read: (id, index) => audio(id, index).bytes(),
    async text(id, index) {
      const file = caption(id, index);
      return file.exists ? file.text() : undefined;
    },
    saveText: (id, index, text) => commit(caption(id, index), text),
    async remove(id) {
      folder(id).delete();
    },
  };
}

export function mobileMeetingDevice(bot: Pick<MeetingBot, "id" | "spaceId">): MeetingDevice {
  const current = captureSessionScope();
  let root: Directory;
  return {
    async open() {
      const saved = await loadVerifiedScope();
      const user = saved?.apiBase === currentApiBase() ? saved : await verifiedScope();
      if (!current()) throw new Error("Session changed");
      root = new Directory(
        Paths.document,
        "meetings",
        ...[user.apiBase, user.userId, bot.spaceId, bot.id].map(
          (part) => `id-${encodeURIComponent(part)}`,
        ),
      );
      return files(root);
    },
    async capture(signal, recording, interrupted) {
      const { requireOptionalNativeModule } = await import("expo-modules-core");
      const audio = requireOptionalNativeModule<MeetingAudio>("RakazoLiveAudio");
      if (!audio?.startMeeting || !(await microphonePermission(signal)).granted)
        throw new Error("Microphone unavailable");
      if (signal.aborted) return;
      const uri = new Directory(root, recording.record.id).uri;
      if (Platform.OS === "android") {
        const active = await startCallBackground(t`Recording meeting`, "meeting");
        if (!active || signal.aborted) {
          await stopCallBackground("meeting");
          if (signal.aborted) return;
          throw new Error("Microphone service unavailable");
        }
      }
      const blocks = audio.addListener("onMeetingBlock", (event) => {
        // The next full block catches up after unlock without reading protected files while asleep.
        if (event.uri === uri && !signal.aborted && currentForeground())
          recording.nativeBlock(event.index);
      });
      const errors = audio.addListener("onMeetingError", (event) => {
        if (event.uri === uri && !signal.aborted) interrupted();
      });
      const started = audio.startMeeting(uri, VOICE_LIVE_SAMPLE_RATE);
      recording.attachNative(async () => {
        blocks.remove();
        errors.remove();
        try {
          // Startup failures propagate through capture as microphone errors.
          await started.then(
            () => audio.stopMeeting(uri),
            () => undefined,
          );
        } finally {
          await stopCallBackground("meeting");
        }
      });
      await started;
    },
    async transcribe(wav, signal) {
      const context = await captureApiRequestContext(bot.spaceId);
      if (!current()) throw new Error("Session changed");
      return transcribeClip({ base64: bytesToBase64(wav), mimeType: "audio/wav" }, signal, context);
    },
    async download(recording) {
      const { shareAsync } = await import("expo-sharing");
      const file = new File(Paths.cache, `meeting-${recording.record.id}.wav`);
      file.create({ overwrite: true });
      try {
        const handle = file.open();
        try {
          for await (const block of recording.audio()) await handle.writeBytes(block);
        } finally {
          handle.close();
        }
        await shareAsync(file.uri, { mimeType: "audio/wav" });
      } finally {
        if (file.exists) file.delete();
      }
    },
  };
}
