import type { MeetingBot, MeetingDevice } from "@rakazo/chat-ui/in-person-meeting";
import { VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { RecordingStore } from "@rakazo/core";
import { ClientError, isAbortError, requestDeadline, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { beginMeetingCapture } from "../../../lib/calls/call-activity";
import { sessionChangedUnderPage } from "../../../lib/calls/call-session";
import { transcriptionLanguage } from "../../../lib/calls/dictation";
import { float32ToPcm16AtTargetRate } from "../../../lib/calls/live-voice-client";
import { claimMeetingMicrophone } from "../../../lib/calls/meeting-microphone";
import { transcribeAudio } from "../../../lib/calls/transcribe-audio";
import { ensureVoiceConsent } from "../../../lib/calls/voice-consent";
import { downloadBlob } from "../../../lib/pages/artifact-open";

function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("rakazo-meeting-audio", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("recordings");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function openStore(scope: string): Promise<RecordingStore> {
  const db = await database();
  db.onversionchange = () => db.close();
  function run<T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
    signal?: AbortSignal,
  ) {
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction("recordings", mode, { durability: "strict" });
      const request = operation(tx.objectStore("recordings"));
      const abort = () => tx.abort();
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", abort);
        resolve(request.result);
      };
      tx.onabort = () => {
        signal?.removeEventListener("abort", abort);
        reject(tx.error);
      };
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
  const range = (...path: string[]) => IDBKeyRange.bound([scope, ...path], [scope, ...path, []]);
  return {
    close: () => db.close(),
    claim(id) {
      // An exclusive lock covers capture, tail transcription, export and deletion.
      // The browser releases it even when the recording tab crashes.
      return new Promise<() => void>((resolve, reject) => {
        navigator.locks
          .request(`rakazo-meeting:${id}`, { ifAvailable: true }, (lock) => {
            if (!lock) throw new ClientError("CONFLICT", "Recording in use");
            return new Promise<void>((unlock) => resolve(unlock));
          })
          .catch(reject);
      });
    },
    list: () => run("readonly", (s) => s.getAll(range("index"))),
    async create(record) {
      // Browsers may evict best-effort storage under disk pressure.
      if (navigator.storage?.persist)
        void bestEffort("retain local meeting audio", navigator.storage.persist());
      await run("readwrite", (s) => s.add(record, [scope, "index", record.id]));
    },
    async append(id, index, pcm, signal) {
      await run(
        "readwrite",
        (s) => {
          s.add(pcm, [scope, id, "pcm", index]);
          return s.add(pcm.length, [scope, id, "sizes", index]);
        },
        signal,
      );
    },
    sizes: (id) => run("readonly", (s) => s.getAll(range(id, "sizes"))),
    read: (id, index) => run("readonly", (s) => s.get([scope, id, "pcm", index])),
    text: (id, index) => run("readonly", (s) => s.get([scope, id, "text", index])),
    async saveText(id, index, text) {
      await run("readwrite", (s) => s.put(text, [scope, id, "text", index]));
    },
    remove: (id) =>
      run("readwrite", (s) => {
        s.delete(range(id));
        return s.delete([scope, "index", id]);
      }),
  };
}

export function browserMeetingDevice(
  userId: string | null,
  spaceId?: MeetingBot["spaceId"],
): MeetingDevice {
  return {
    async open() {
      if (!userId) throw new Error("No signed-in user");
      return openStore(userId);
    },
    async capture(signal, recording, interrupted) {
      beginMeetingCapture(interrupted, signal);
      await claimMeetingMicrophone(signal, interrupted);
      signal.throwIfAborted();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      let context: AudioContext | undefined;
      const release = () => {
        for (const track of stream.getTracks()) track.stop();
        void context?.close();
      };
      if (signal.aborted) return release();
      signal.addEventListener("abort", release, { once: true });
      try {
        for (const track of stream.getTracks()) track.onended = interrupted;
        context = new AudioContext({ sampleRate: VOICE_LIVE_SAMPLE_RATE });
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(2048, 1, 1);
        processor.onaudioprocess = ({ inputBuffer }) => {
          if (!signal.aborted)
            recording.push(
              float32ToPcm16AtTargetRate(
                inputBuffer.getChannelData(0),
                inputBuffer.sampleRate,
                VOICE_LIVE_SAMPLE_RATE,
              ),
            );
        };
        source.connect(processor);
        processor.connect(context.destination);
        const startup = requestDeadline(5000, "Meeting audio did not start", signal);
        try {
          await withAbort(context.resume(), startup.signal);
        } finally {
          startup.dispose();
        }
      } catch (error) {
        signal.removeEventListener("abort", release);
        release();
        throw error;
      }
    },
    async transcribe(wav, signal) {
      if (!userId || !spaceId || sessionChangedUnderPage()) throw new Error("Session changed");
      await ensureVoiceConsent(spaceId, undefined, signal, userId);
      if (sessionChangedUnderPage()) throw new Error("Session changed");
      return transcribeAudio(wav, {
        spaceId,
        expectedUserId: userId,
        mimeType: "audio/wav",
        language: transcriptionLanguage(),
        signal,
      });
    },
    async download(recording) {
      const suggestedName = `meeting-${recording.record.started}.wav`;
      const browser = window as Window & {
        showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
      };
      if (browser.showSaveFilePicker) {
        let file: FileSystemFileHandle;
        try {
          file = await browser.showSaveFilePicker({ suggestedName });
        } catch (error) {
          if (isAbortError(error)) return;
          throw error;
        }
        const destination = await file.createWritable();
        try {
          for await (const block of recording.audio())
            await destination.write(new Uint8Array(block));
          await destination.close();
        } catch (error) {
          await bestEffort("discard partial meeting export", destination.abort());
          throw error;
        }
        return;
      }
      // Browsers without a file picker can spool a streamed response to a Blob.
      const audio = recording.audio();
      const stream = new ReadableStream({
        async pull(controller) {
          const next = await audio.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
      });
      downloadBlob(
        suggestedName,
        await new Response(stream, { headers: { "Content-Type": "audio/wav" } }).blob(),
      );
    },
  };
}
