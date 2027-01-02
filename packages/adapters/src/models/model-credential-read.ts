import type { SecretStore } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";

/** Keep high-volume read telemetry out of the account audit log and the request's DB transaction. */
export async function readModelCredential(
  store: Pick<SecretStore, "load">,
  ciphertext: string,
  recordId: string,
  purpose:
    | "settings"
    | "sign_in_expiry"
    | "catalog"
    | "selection"
    | "probe"
    | "connection"
    | "run"
    | "team_chat"
    | "refresh"
    | "deployment"
    | "media"
    | "voice"
    | "credits",
  /** Stops waiting on a remote store; the read itself may still finish for others sharing it. */
  signal?: AbortSignal,
): Promise<string> {
  const start = performance.now();
  let success = false;
  try {
    const value = await store.load(ciphertext, signal ? { recordId, signal } : recordId);
    success = true;
    return value;
  } finally {
    getLogger()[success ? "info" : "warn"]("model.credential.read", {
      "model.record_id": recordId,
      "model.read_purpose": purpose,
      "model.read_success": success,
      "model.read_ms": Math.round(performance.now() - start),
    });
  }
}
