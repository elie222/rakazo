import { createHash } from "node:crypto";
import type { Actor, McpDeviceFlow, McpSourcePreset } from "@rakazo/contracts";
import { ClientError, deadlineSignal } from "@rakazo/core";
import { openAesGcm, sealAesGcm } from "@rakazo/core/node/aes-gcm";
import { bestEffort } from "@rakazo/logging";
import { z } from "zod";

const DEVICE_FLOW_TIMEOUT_MS = 15_000;
const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

const SessionPayloadSchema = z.object({
  presetId: z.string().min(1),
  deviceCode: z.string().min(1),
  expiresAt: z.number().int().positive(),
});

const BeginResponseSchema = z.object({
  device_code: z.string().min(1),
  user_code: z.string().min(1),
  verification_uri: z.url({ protocol: /^https$/ }),
  expires_in: z.coerce.number().int().positive().default(900),
  interval: z.coerce.number().int().positive().default(5),
});

const PollResponseSchema = z.object({
  access_token: z.string().min(1).optional(),
  error: z.string().optional(),
  interval: z.coerce.number().int().positive().optional(),
});

export type DeviceFlowPreset = McpSourcePreset & { url: string; deviceFlow: McpDeviceFlow };

function deriveKey(secret: string): Buffer {
  return createHash("sha256").update(secret).update("\0mcp-device-flow-key").digest();
}

function sessionAad(actor: Pick<Actor, "userId" | "spaceId">): Buffer {
  return Buffer.from(`${actor.userId}:${actor.spaceId}`);
}

export function sealDeviceFlowSession(
  payload: z.infer<typeof SessionPayloadSchema>,
  actor: Pick<Actor, "userId" | "spaceId">,
  encryptionKey: string,
): string {
  const sealed = sealAesGcm(
    Buffer.from(JSON.stringify(payload), "utf8"),
    deriveKey(encryptionKey),
    sessionAad(actor),
  );
  return sealed.toString("base64url");
}

export function openDeviceFlowSession(
  token: string,
  actor: Pick<Actor, "userId" | "spaceId">,
  encryptionKey: string,
): z.infer<typeof SessionPayloadSchema> | null {
  try {
    const raw = Buffer.from(token, "base64url");
    const plain = openAesGcm(raw, deriveKey(encryptionKey), sessionAad(actor));
    if (!plain) return null;
    const parsed = SessionPayloadSchema.safeParse(JSON.parse(plain.toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Start an RFC 8628 device authorization flow for a built-in MCP preset. */
export async function beginMcpDeviceFlow(
  preset: DeviceFlowPreset,
  actor: Pick<Actor, "userId" | "spaceId">,
  encryptionKey: string,
  options: { signal?: AbortSignal; fetch?: typeof fetch; now?: () => number } = {},
) {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const body = new URLSearchParams({ client_id: preset.deviceFlow.clientId });
  if (preset.deviceFlow.scope) body.set("scope", preset.deviceFlow.scope);
  const response = await fetchFn(preset.deviceFlow.authorizationEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body,
    signal: deadlineSignal(DEVICE_FLOW_TIMEOUT_MS, options.signal),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ClientError("SERVICE_UNAVAILABLE", `Could not start ${preset.name} sign-in.`);
  }
  const parsed = BeginResponseSchema.safeParse(
    await bestEffort("parse device flow begin response", response.json()),
  );
  if (!parsed.success) {
    throw new ClientError(
      "SERVICE_UNAVAILABLE",
      `${preset.name} returned an unexpected sign-in response.`,
    );
  }
  const { device_code, user_code, verification_uri, expires_in, interval } = parsed.data;
  const sessionToken = sealDeviceFlowSession(
    {
      presetId: preset.id,
      deviceCode: device_code,
      expiresAt: now() + expires_in * 1000,
    },
    actor,
    encryptionKey,
  );
  return {
    sessionToken,
    userCode: user_code,
    verificationUri: verification_uri,
    expiresIn: expires_in,
    interval,
  };
}

type DeviceFlowPollOutcome =
  | { status: "pending" }
  | { status: "slow_down"; interval?: number }
  | { status: "expired" }
  | { status: "denied" }
  | { status: "authorized"; preset: DeviceFlowPreset; accessToken: string };

/** Poll an RFC 8628 device authorization session for an access token. */
export async function pollMcpDeviceFlow(
  sessionToken: string,
  presets: readonly McpSourcePreset[],
  actor: Pick<Actor, "userId" | "spaceId">,
  encryptionKey: string,
  options: { signal?: AbortSignal; fetch?: typeof fetch; now?: () => number } = {},
): Promise<DeviceFlowPollOutcome> {
  const now = options.now ?? Date.now;
  const session = openDeviceFlowSession(sessionToken, actor, encryptionKey);
  if (!session) throw new ClientError("BAD_REQUEST", "Invalid sign-in session.");
  if (now() >= session.expiresAt) return { status: "expired" };
  const preset = presets.find(
    (entry): entry is DeviceFlowPreset =>
      entry.id === session.presetId && Boolean(entry.url) && Boolean(entry.deviceFlow),
  );
  if (!preset) throw new ClientError("NOT_FOUND", "This integration is not available.");
  const fetchFn = options.fetch ?? fetch;
  const response = await fetchFn(preset.deviceFlow.tokenEndpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: preset.deviceFlow.clientId,
      device_code: session.deviceCode,
      grant_type: DEVICE_CODE_GRANT_TYPE,
    }),
    signal: deadlineSignal(DEVICE_FLOW_TIMEOUT_MS, options.signal),
  });
  const parsed = PollResponseSchema.safeParse(
    await bestEffort("parse device flow poll response", response.json()),
  );
  if (!parsed.success) {
    throw new ClientError("SERVICE_UNAVAILABLE", `Could not verify ${preset.name} sign-in.`);
  }
  if (parsed.data.access_token) {
    return { status: "authorized", preset, accessToken: parsed.data.access_token };
  }
  switch (parsed.data.error) {
    case "authorization_pending":
      return { status: "pending" };
    case "slow_down":
      return { status: "slow_down", interval: parsed.data.interval };
    case "expired_token":
      return { status: "expired" };
    case "access_denied":
      return { status: "denied" };
    default:
      throw new ClientError("SERVICE_UNAVAILABLE", `Could not complete ${preset.name} sign-in.`);
  }
}
