import { t } from "@lingui/core/macro";
import type { MeetingBot, MeetingDevice } from "@rakazo/chat-ui/in-person-meeting";
import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import { VOICE_LIVE_SAMPLE_RATE } from "@rakazo/contracts/voice-live";
import type { RecordingStore } from "@rakazo/core";
import { ClientError, requestDeadline, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { beginMeetingCapture } from "../../../lib/calls/call-activity";
import { readTranscriptionBody, transcriptionLanguage } from "../../../lib/calls/dictation";
import { bytesToBase64, float32ToPcm16AtTargetRate } from "../../../lib/calls/live-voice-client";
import { claimMeetingMicrophone } from "../../../lib/calls/meeting-microphone";
import { ensureVoiceConsent, invalidateVoiceConsent } from "../../../lib/calls/voice-consent";
import { downloadBlob } from "../../../lib/pages/artifact-open";
import { withSpaceHeaders } from "../../../lib/query/rpc";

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
      signal?.addEventListener("abort", abort, { once: true });
      tx.oncomplete = () => {
        signal?.removeEventListener("abort", abort);
        resolve(request.result);
      };
      tx.onabort = () => {
        signal?.removeEventListener("abort", abort);
        reject(tx.error);
      };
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
    },
    async transcribe(wav, signal) {
      if (!spaceId) throw new Error("Missing meeting destination");
      await ensureVoiceConsent(spaceId, undefined, signal);
      const response = await fetch("/api/voice/transcribe", {
        method: "POST",
        credentials: "include",
        signal,
        headers: withSpaceHeaders({ "content-type": "application/json" }, spaceId),
        body: JSON.stringify({
          audioBase64: bytesToBase64(wav),
          mimeType: "audio/wav",
          language: transcriptionLanguage(),
        }),
      });
      const body = await readTranscriptionBody(response, signal);
      if (!response.ok || typeof body.text !== "string") {
        if (body.code === "AI_CONSENT_REQUIRED") {
          invalidateVoiceConsent();
          throw new ClientError("FORBIDDEN", AI_CONSENT_REQUIRED, body.code);
        }
        throw new Error(t`Could not transcribe that recording.`);
      }
      return body.text;
    },
    async download(recording) {
      const parts: BlobPart[] = [];
      for await (const block of recording.audio()) parts.push(new Blob([new Uint8Array(block)]));
      downloadBlob(
        `meeting-${recording.record.started}.wav`,
        new Blob(parts, { type: "audio/wav" }),
      );
    },
  };
}
