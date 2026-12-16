import { SandboxRateLimitError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { abortableDelay } from "@rakazo/core";
import {
  SandboxConnectionRequiredError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";

/** Desktop states the ECD API reports; anything else is treated as in transition. */
export type WuyingDesktopStatus = string;

export interface WuyingOpenApiConfig {
  accessKeyId: string;
  accessKeySecret: string;
  regionId: string;
}

/** A bearer token for the desktop's MCP gateway. */
interface WuyingGatewayToken {
  token: string;
  /** When to ask for the token again, a week before this one stops working. */
  renewAt: number;
}

/** The control-plane calls a Wuying computer needs: its state, power, screen login and gateway token. */
export interface WuyingControlPlane {
  desktopStatus(desktopId: string, signal: AbortSignal): Promise<WuyingDesktopStatus | null>;
  startDesktop(desktopId: string, signal: AbortSignal): Promise<void>;
  stopDesktop(desktopId: string, signal: AbortSignal): Promise<void>;
  authCode(endUserId: string, signal: AbortSignal): Promise<string>;
  /** The end user's current token for this desktop's gateway, issued first when there is none. */
  gatewayToken(
    desktopId: string,
    endUserId: string,
    signal: AbortSignal,
  ): Promise<WuyingGatewayToken>;
}

const REQUEST_TIMEOUT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1_000;
/**
 * A new token does not end an older one and nothing revokes one, so a token is only as safe as
 * it is short-lived: each is issued for two weeks and replaced after one.
 */
const GATEWAY_TOKEN_LIFE_MS = 14 * DAY_MS;
const GATEWAY_TOKEN_RENEW_MS = 7 * DAY_MS;
/** Part of the gateway refuses a token for a second or two after it is issued. */
const GATEWAY_TOKEN_SETTLE_MS = 3_000;
/** Reads that fail for no stated reason are asked once more before the screen or run gives up. */
const READ_RETRY_MS = 1_000;

// Resolves the constructor from SDK builds that publish CommonJS with a default export,
// under both Node and bundler module resolution.
function cjsDefault<T>(module: T): T extends { default: infer C } ? C : T {
  return ((module as { default?: unknown }).default ?? module) as T extends { default: infer C }
    ? C
    : T;
}

// Loaded only when a configured Wuying provider first uses its control plane.
async function loadClients(config: WuyingOpenApiConfig) {
  const [ecd, appstream, openapi, dara] = await Promise.all([
    import("@alicloud/ecd20200930"),
    import("@alicloud/appstream-center20210218"),
    import("@alicloud/openapi-core"),
    import("@darabonba/typescript"),
  ]);
  const EcdClient = cjsDefault(ecd.default);
  const AppstreamClient = cjsDefault(appstream.default);
  const desktop = new EcdClient(
    new openapi.$OpenApiUtil.Config({
      ...config,
      endpoint: `ecd.${config.regionId}.aliyuncs.com`,
    }),
  );
  const login = new AppstreamClient(
    new openapi.$OpenApiUtil.Config({
      ...config,
      endpoint: "appstream-center.aliyuncs.com",
    }),
  );
  const runtime = new dara.RuntimeOptions({
    connectTimeout: REQUEST_TIMEOUT_MS,
    readTimeout: REQUEST_TIMEOUT_MS,
    autoretry: false,
  });
  return { ecd, appstream, openapi, desktop, login, runtime };
}

export class WuyingOpenApi implements WuyingControlPlane {
  private clients?: ReturnType<typeof loadClients>;

  constructor(private readonly config: WuyingOpenApiConfig) {}

  async desktopStatus(desktopId: string, signal: AbortSignal) {
    return this.read(
      "DescribeDesktops",
      signal,
      async () => (await this.describe(desktopId, signal))?.desktopStatus ?? null,
    );
  }

  private async describe(desktopId: string, signal: AbortSignal) {
    const { ecd, desktop, runtime } = await this.load();
    signal.throwIfAborted();
    const response = await desktop.describeDesktopsWithOptions(
      new ecd.DescribeDesktopsRequest({ regionId: this.config.regionId, desktopId: [desktopId] }),
      runtime,
    );
    return response.body?.desktops?.find((entry) => entry.desktopId === desktopId);
  }

  async startDesktop(desktopId: string, signal: AbortSignal) {
    await this.call("StartDesktops", signal, async () => {
      const { ecd, desktop, runtime } = await this.load();
      signal.throwIfAborted();
      await desktop.startDesktopsWithOptions(
        new ecd.StartDesktopsRequest({ regionId: this.config.regionId, desktopId: [desktopId] }),
        runtime,
      );
    });
  }

  async stopDesktop(desktopId: string, signal: AbortSignal) {
    await this.call("StopDesktops", signal, async () => {
      const { ecd, desktop, runtime } = await this.load();
      signal.throwIfAborted();
      await desktop.stopDesktopsWithOptions(
        new ecd.StopDesktopsRequest({ regionId: this.config.regionId, desktopId: [desktopId] }),
        runtime,
      );
    });
  }

  async authCode(endUserId: string, signal: AbortSignal) {
    const code = await this.read("GetAuthCode", signal, async () => {
      const { appstream, login, runtime } = await this.load();
      signal.throwIfAborted();
      const response = await login.getAuthCodeWithOptions(
        new appstream.GetAuthCodeRequest({ endUserId }),
        runtime,
      );
      return response.body?.authModel?.authCode;
    });
    if (!code) throw new SandboxUnresponsiveError("Wuying returned no screen login code");
    return code;
  }

  async gatewayToken(desktopId: string, endUserId: string, signal: AbortSignal) {
    const current = await this.read("GetLatestThirdAppAccessToken", signal, async () => {
      try {
        return await this.gatewayTokenCall("GetLatestThirdAppAccessToken", desktopId, endUserId);
      } catch (error) {
        // None was issued yet, or the last one ran out.
        if ((error as { code?: unknown } | null)?.code === "AccessToken.NotFound") return null;
        throw error;
      }
    });
    // One issued elsewhere for longer is left unused rather than relied on for months. The day
    // of slack keeps a clock that runs behind Wuying's from seeing its own token as one.
    const longLived =
      current &&
      current.renewAt + GATEWAY_TOKEN_RENEW_MS - Date.now() > GATEWAY_TOKEN_LIFE_MS + DAY_MS;
    if (current && !longLived && Date.now() < current.renewAt) return current;
    const issued = await this.call("CreateThirdAppAccessToken", signal, () =>
      this.gatewayTokenCall("CreateThirdAppAccessToken", desktopId, endUserId, {
        Expiration: GATEWAY_TOKEN_LIFE_MS / 1_000,
      }),
    );
    if (!issued) throw new SandboxUnresponsiveError("Wuying returned no gateway token");
    await abortableDelay(GATEWAY_TOKEN_SETTLE_MS, signal);
    return issued;
  }

  /**
   * The pinned SDK has no method for these two calls, so they go through its client's own
   * request, with the parameters the newer SDK sends.
   */
  private async gatewayTokenCall(
    action: "GetLatestThirdAppAccessToken" | "CreateThirdAppAccessToken",
    desktopId: string,
    endUserId: string,
    more: Record<string, unknown> = {},
  ): Promise<WuyingGatewayToken | null> {
    const { openapi, login, runtime } = await this.load();
    const response = await login.callApi(
      new openapi.$OpenApiUtil.Params({
        action,
        version: "2021-02-18",
        protocol: "HTTPS",
        pathname: "/",
        method: "POST",
        authType: "AK",
        style: "RPC",
        reqBodyType: "formData",
        bodyType: "json",
      }),
      new openapi.$OpenApiUtil.OpenApiRequest({
        body: {
          EndUserId: endUserId,
          Resource: JSON.stringify({ ResourceId: desktopId, ResourceType: "DESKTOP" }),
          ...more,
        },
      }),
      runtime,
    );
    const { AccessToken, ExpiresAt } = (response.body ?? {}) as Record<string, unknown>;
    if (typeof AccessToken !== "string" || !AccessToken || !Number(ExpiresAt)) return null;
    return { token: AccessToken, renewAt: Number(ExpiresAt) - GATEWAY_TOKEN_RENEW_MS };
  }

  private load() {
    this.clients ??= loadClients(this.config);
    const pending = this.clients;
    pending.catch(() => {
      if (this.clients === pending) this.clients = undefined;
    });
    return pending;
  }

  /** A call with no side effect, such as a status read or a fresh login code, may be repeated. */
  private async read<T>(action: string, signal: AbortSignal, request: () => Promise<T>) {
    try {
      return await this.call(action, signal, request);
    } catch (error) {
      if (!(error instanceof SandboxUnresponsiveError)) throw error;
      await abortableDelay(READ_RETRY_MS, signal);
      return this.call(action, signal, request);
    }
  }

  private async call<T>(
    action: string,
    signal: AbortSignal,
    request: () => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    try {
      // The SDK has no AbortSignal API. Bound its network calls and stop awaiting on cancel.
      return await new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        request()
          .then(resolve, reject)
          .finally(() => signal.removeEventListener("abort", abort));
      });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      // SDK errors may contain signed URLs, credentials and response bodies. Never propagate them.
      const { code, statusCode } = (error ?? {}) as { code?: unknown; statusCode?: unknown };
      if (statusCode === 429 || (typeof code === "string" && code.startsWith("Throttling")))
        throw new SandboxRateLimitError();
      // A refused AccessKey stays refused, so it is reported as such rather than as a retry.
      if (
        statusCode === 401 ||
        (typeof code === "string" && /^(InvalidAccessKey|SignatureDoesNotMatch)/.test(code))
      )
        throw new SandboxConnectionRequiredError(`Wuying ${action}: the AccessKey was refused`);
      if (
        statusCode === 403 ||
        (typeof code === "string" && /^(Forbidden|NoPermission)/.test(code))
      )
        throw new SandboxConnectionRequiredError(
          `Wuying ${action}: the AccessKey is not allowed this action`,
        );
      if (
        typeof code === "string" &&
        /^(InvalidDesktop\.NotFound|DesktopNotFound|NotFound)$/.test(code)
      )
        throw sandboxNotFoundError(`Wuying ${action}: desktop not found`);
      throw new SandboxUnresponsiveError(`Wuying ${action} failed`);
    }
  }
}
