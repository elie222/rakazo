import type { AiConsentStatus, AiRecipient, LiveConsent, SettingsScope } from "@rakazo/contracts";
import { ensureAiDataConsent } from "@rakazo/core";
import { createSpaceRpc } from "../query/rpc";

export type VoiceConsentRequest = {
  recipient: AiRecipient;
  privacyUrl?: string;
  finish(allowed: boolean): void;
};
let requests: VoiceConsentRequest[] = [];
const allowedUntil = new Map<string, number>();
const CONSENT_CACHE_MS = 30_000;
let consentGeneration = 0;
let requestSerial = 0;

export function invalidateVoiceConsent() {
  allowedUntil.clear();
  consentGeneration += 1;
}
const watchers = new Set<() => void>();
function emit() {
  for (const watcher of watchers) watcher();
}
export function subscribeVoiceConsent(watcher: () => void) {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}
export const pendingVoiceConsent = () => requests[0] ?? null;
export function cancelVoiceConsent() {
  invalidateVoiceConsent();
  for (const request of [...requests]) request.finish(false);
}
export function promptDataConsent(
  recipient: AiRecipient,
  privacyUrl?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const cancel = () => request.finish(false);
    const request: VoiceConsentRequest = {
      recipient,
      privacyUrl,
      finish(allowed) {
        if (!requests.includes(request)) return;
        requests = requests.filter((item) => item !== request);
        signal?.removeEventListener("abort", cancel);
        if (signal?.aborted) reject(signal.reason);
        else resolve(allowed);
        emit();
      },
    };
    requests = [...requests, request];
    signal?.addEventListener("abort", cancel, { once: true });
    emit();
  });
}

/** Pin disclosure and its grant to the same Space as the pending speech request. */
export async function ensureVoiceConsent(
  spaceId: string | null,
  scope?: SettingsScope,
  signal?: AbortSignal,
  expectedUserId?: string,
  liveVoice = false,
) {
  signal?.throwIfAborted();
  const key = JSON.stringify([spaceId, scope, expectedUserId, liveVoice]);
  if ((allowedUntil.get(key) ?? 0) > Date.now()) return;
  const generation = consentGeneration;
  const client = createSpaceRpc(spaceId, expectedUserId);
  await ensureAiDataConsent({
    uses: ["voice"],
    status: () =>
      client.aiConsent.status(
        {
          uses: ["voice"],
          ...(liveVoice ? { liveVoice } : {}),
          ...(scope ? { settingsScope: scope } : {}),
        },
        { signal },
      ),
    prompt: (recipient, privacyUrl) => promptDataConsent(recipient, privacyUrl, signal),
    allow: (input) => {
      signal?.throwIfAborted();
      return client.aiConsent.allow({ ...input, ...(scope ? { settingsScope: scope } : {}) });
    },
    decline: (input) => {
      signal?.throwIfAborted();
      return client.aiConsent.decline(input, { signal });
    },
    coalesceKey: JSON.stringify([key, signal ? ++requestSerial : null]),
  });
  signal?.throwIfAborted();
  if (generation === consentGeneration) allowedUntil.set(key, Date.now() + CONSENT_CACHE_MS);
}

// Screen control uses the primary voice service only. The native confirmation covers
// both audio and app access, and cancelling it must never grant audio sharing.
export async function approveLiveControl(
  status: AiConsentStatus,
  share: (consent: LiveConsent) => Promise<string | undefined> | undefined,
  allow: (input: { scope: string; version: string; keys: string[] }) => Promise<unknown>,
) {
  const { scope, version } = status;
  const recipients = status.recipients.filter((r) => r.use === "voice" && !r.optional);
  const grant = await share({
    scope,
    version,
    recipients: recipients.map(({ key, name, allowed }) => ({ key, name, allowed })),
  });
  if (!grant) return;
  const keys = recipients.filter((r) => !r.allowed).map((r) => r.key);
  if (keys.length) await allow({ scope, version, keys });
  return grant;
}
