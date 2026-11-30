import type { PrismaClient } from "@rakazo/db";
import { sandboxKindCapabilities } from "../sandbox/sandbox-kind-capabilities.js";
import type { HostComputerEnvironment, HostComputerRequest } from "./host-computer-protocol.js";
import { HostComputerSandbox } from "./host-computer-sandbox.js";
import { UserDeviceOfflineError } from "./user-device-gateway.js";
import type { UserDevice, UserDeviceGateway } from "./user-device-protocol.js";

export const HOST_COMPUTER_DEVICE_ID = "this-computer";
const THIS_COMPUTER = { deviceId: HOST_COMPUTER_DEVICE_ID, name: "This computer" };

/**
 * On the desktop app's own server, "Let bots use this computer" makes it every bot's computer.
 * This also offers its apps to the owner's own runs, through the same screen tools and per-app
 * approval as a paired computer. Its commands already run as the bot's computer, so only the
 * screen goes this way.
 */
export function withHostComputerScreen(
  devices: UserDeviceGateway | undefined,
  options: { prisma: PrismaClient; sandboxKind: string; url?: string; token?: string },
): UserDeviceGateway | undefined {
  const { prisma, url, token } = options;
  if (!sandboxKindCapabilities(options.sandboxKind).offersHostComputer || !url || !token)
    return devices;
  const host = new HostComputerSandbox(url, token);
  // Kept from the last answer, so a missed one leaves it listed as offline rather than unpaired:
  // runs offer its tools by what is listed, and that must not change while access stays on.
  // Forgotten whenever access is found off, so a new access period lists it only once it answers.
  let lastPlatform: string | undefined;

  // Approvals count from the latest settings change, so turning access off and on asks again.
  async function enabledSince() {
    const settings = await prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { computerHost: true, updatedAt: true },
    });
    return settings?.computerHost === "this-mac" ? settings.updatedAt : null;
  }

  /**
   * This computer as the desktop app answers for it, or null while the app is closed, inactive,
   * slow, or refuses the probe. A platform it did report stays in lastPlatform.
   */
  async function probeHost(): Promise<UserDevice | null> {
    try {
      let environment: HostComputerEnvironment | undefined;
      for await (const value of host.stream<HostComputerEnvironment>(
        { method: "environment", botId: HOST_COMPUTER_DEVICE_ID },
        AbortSignal.timeout(5_000),
      ))
        environment = value;
      if (environment) lastPlatform = environment.platform;
      return environment
        ? { ...THIS_COMPUTER, platform: environment.platform, screenOnly: true }
        : null;
    } catch {
      return null;
    }
  }

  /** This computer while the owner's grant stands and the app answers; null otherwise. */
  async function hostDevice(): Promise<UserDevice | null> {
    if (!(await enabledSince())) {
      lastPlatform = undefined;
      return null;
    }
    return probeHost();
  }

  return {
    async connected(userId, deviceId) {
      if (deviceId === HOST_COMPUTER_DEVICE_ID) return hostDevice();
      const paired = await devices?.connected(userId, deviceId);
      return paired ?? (deviceId === undefined ? hostDevice() : null);
    },
    async list(userId) {
      const paired = (await devices?.list(userId)) ?? [];
      // Access off forgets the platform, so a new grant does not offer tools from the last one.
      if (!(await enabledSince())) {
        lastPlatform = undefined;
        return paired;
      }
      // The app can be closed, inactive or slow while the grant stands. The computer stays listed,
      // offline, so an approved call can wait. The platform last reported stays, so a missed answer
      // does not change the tools runs offer. Until the app has answered, no platform is known and
      // its screen tools are not offered yet.
      const local = await probeHost();
      const platform = local?.platform ?? lastPlatform;
      return [
        ...paired,
        {
          ...THIS_COMPUTER,
          ...(platform ? { platform } : {}),
          connected: local !== null,
          screenOnly: true,
          bound: Boolean(local) && !paired.some((device) => device.bound),
        },
      ];
    },
    async pairedSince(userId) {
      return (await devices?.pairedSince(userId)) ?? enabledSince();
    },
    async *request<T>(
      userId: string,
      request: HostComputerRequest,
      signal: AbortSignal,
      deviceId?: string,
    ): AsyncIterable<T> {
      if (deviceId !== HOST_COMPUTER_DEVICE_ID) {
        if (!devices) throw new UserDeviceOfflineError();
        yield* devices.request<T>(userId, request, signal, deviceId);
        return;
      }
      if (request.method !== "screenObserve" && request.method !== "screenAct")
        throw new Error("Only screen control reaches this computer this way");
      if (!(await enabledSince())) throw new UserDeviceOfflineError();
      yield* host.stream<T>(request, signal);
    },
  };
}
