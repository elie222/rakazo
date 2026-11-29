const messagesRoute = "/api/anthropic/v1/messages?beta=true";
const messagesUrl = `https://api.z.ai${messagesRoute}`;

type TextEnvelope = Readonly<{
  method: string;
  path: string;
  body: Record<string, unknown>;
}>;

/**
 * For a single admitted text turn. The egress owner supplies the exact connection's
 * credential and signal; neither is taken from headers or from the message body.
 * The launcher must separately enforce a bounded parser and prevent direct egress.
 */
export function createCompatibleTextEgress(
  { modelId, token, signal }: Readonly<{ modelId: string; token: string; signal: AbortSignal }>,
  send: typeof fetch,
) {
  let sent = false;
  return async ({ method, path, body }: TextEnvelope): Promise<Response> => {
    if (!token || signal.aborted || sent || method !== "POST" || path !== messagesRoute)
      throw new Error("The compatible transport refused the request.");
    if (
      body.model !== modelId ||
      body.stream !== true ||
      !Array.isArray(body.messages) ||
      body.mcp_servers !== undefined ||
      body.tool_choice !== undefined ||
      (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length !== 0))
    )
      throw new Error("The compatible transport refused the request.");
    // Reserve before the first await; both HTTP denials and ambiguous I/O consume the slot.
    sent = true;
    try {
      const response = await send(messagesUrl, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });
      if (response.status < 300 || response.status >= 400) return response;
      await response.body?.cancel();
    } catch {
      throw new Error("The compatible transport did not complete.");
    }
    throw new Error("The compatible transport refused the response.");
  };
}
