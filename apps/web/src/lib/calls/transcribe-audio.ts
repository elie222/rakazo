import { t } from "@lingui/core/macro";
import { AI_CONSENT_REQUIRED } from "@rakazo/contracts";
import {
  bytesToBase64,
  ClientError,
  cancelResponseBody,
  MAX_TRANSCRIPTION_RESPONSE_BYTES,
  readJsonObjectWithin,
  withAbort,
} from "@rakazo/core";
import { withSpaceHeaders } from "../query/rpc.js";
import { voiceAccountErrorText } from "../query/user-error.js";
import { invalidateVoiceConsent } from "./voice-consent.js";

export async function transcribeAudio(
  audio: Uint8Array,
  {
    spaceId,
    expectedUserId,
    signal,
    ...clip
  }: {
    spaceId: string | null;
    expectedUserId?: string;
    signal: AbortSignal;
    mimeType: string;
    language?: string;
    callId?: string;
  },
) {
  signal.throwIfAborted();
  const response = await withAbort(
    fetch("/api/voice/transcribe", {
      method: "POST",
      headers: withSpaceHeaders({ "content-type": "application/json" }, spaceId, expectedUserId),
      credentials: "include",
      body: JSON.stringify({ audioBase64: bytesToBase64(audio), ...clip }),
      signal,
    }),
    signal,
  );
  if (signal.aborted) {
    cancelResponseBody(response);
    signal.throwIfAborted();
  }
  const body = await readJsonObjectWithin<{ text?: string; error?: string; code?: string }>(
    response,
    {
      maxBytes: MAX_TRANSCRIPTION_RESPONSE_BYTES,
      tooLargeMessage: t`Transcription response is too large.`,
      signal,
    },
  );
  if (!response.ok || typeof body.text !== "string") {
    if (body.code === "AI_CONSENT_REQUIRED") {
      invalidateVoiceConsent();
      throw new ClientError("FORBIDDEN", AI_CONSENT_REQUIRED, body.code);
    }
    throw new Error(
      voiceAccountErrorText(body) ?? body.error ?? t`Could not transcribe that recording.`,
    );
  }
  return body.text;
}
