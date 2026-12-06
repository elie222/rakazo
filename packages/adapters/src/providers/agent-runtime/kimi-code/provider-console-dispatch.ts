import type { IncomingMessage } from "node:http";
import { request } from "node:https";
import { createKimiConsoleProviderReceipt } from "./provider-receipt.js";

type ConsolePlan = Parameters<typeof createKimiConsoleProviderReceipt>[0];
type TextMessage = { role: "system" | "user" | "assistant"; content: string };
type TextAttempt = Omit<ConsolePlan, "credentialKind" | "region"> & {
  method: string;
  endpoint: string;
  messages: readonly TextMessage[];
};

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_MESSAGES = 128;

function encodeText(request: TextAttempt) {
  if (
    !Array.isArray(request.messages) ||
    !request.messages.length ||
    request.messages.length > MAX_MESSAGES
  )
    return;
  let bytes = 0;
  const messages: TextMessage[] = [];
  for (const message of request.messages) {
    if (
      !message ||
      (message.role !== "system" && message.role !== "user" && message.role !== "assistant") ||
      typeof message.content !== "string"
    )
      return;
    bytes += Buffer.byteLength(message.content);
    if (bytes > MAX_REQUEST_BYTES) return;
    messages.push({ role: message.role, content: message.content });
  }
  const body = Buffer.from(JSON.stringify({ model: request.wireModel, stream: true, messages }));
  if (body.length <= MAX_REQUEST_BYTES) return body;
}

function openStream(endpoint: string, key: string, body: Buffer, signal: AbortSignal) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    // Node HTTPS does not follow redirects. No destination, headers, or key are copied from the child.
    const outgoing = request(
      endpoint,
      {
        method: "POST",
        signal,
        agent: false,
        headers: {
          authorization: `Bearer ${key}`,
          accept: "text/event-stream",
          "accept-encoding": "identity",
          "content-type": "application/json",
          "content-length": body.length,
        },
      },
      resolve,
    );
    outgoing.once("error", reject);
    outgoing.end(body);
  });
}

/** A dormant, one-attempt relay. The launcher supplies an owner-checked connection and deadline.
 * It does not resolve credentials, start a CLI, or expose a network listener. */
export function createKimiConsoleDispatcher(
  plan: ConsolePlan,
  credential: { id: string; kind: string; apiKey: string },
  signal: AbortSignal,
) {
  if (
    credential.id !== plan.connectionId ||
    credential.kind !== plan.credentialKind ||
    !credential.apiKey ||
    credential.apiKey.length > 4096 ||
    /\s/.test(credential.apiKey)
  )
    return;
  const receipt = createKimiConsoleProviderReceipt(plan, signal);
  if (!receipt) return;
  const key = credential.apiKey;

  return {
    endpoint: receipt.endpoint,
    /** Forward must resolve only after the downstream response ends cleanly. */
    async dispatch(
      attempt: TextAttempt,
      forward: (body: AsyncIterable<Uint8Array>) => Promise<void>,
    ) {
      const reservation = receipt.begin(attempt);
      if (!reservation) return { outcome: "rejected" as const };
      const body = encodeText(attempt);
      if (!body) {
        receipt.discard();
        return { outcome: "rejected" as const };
      }
      let response: IncomingMessage | undefined;
      try {
        response = await openStream(receipt.endpoint, key, body, signal);
        if (response.statusCode === 429) return { outcome: "rate_limited" as const };
        if (response.statusCode !== 200) return { outcome: "upstream_failed" as const };
        await forward(reservation.relay(response));
        const completed = receipt.consume();
        if (completed) return { outcome: "completed" as const, receipt: completed };
        return { outcome: "upstream_failed" as const };
      } catch {
        // An upstream or relay error may contain private response data. Keep only a stable outcome.
        return { outcome: "upstream_failed" as const };
      } finally {
        receipt.discard();
        response?.destroy();
      }
    },
  };
}
