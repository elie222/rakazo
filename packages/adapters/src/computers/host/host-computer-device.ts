import type { PrismaClient } from "@rakazo/db";
import { sandboxKindCapabilities } from "../sandbox/sandbox-kind-capabilities.js";
import type { HostComputerEnvironment, HostComputerRequest } from "./host-computer-protocol.js";
import { HostComputerSandbox } from "./host-computer-sandbox.js";
import { UserDeviceOfflineError } from "./user-device-gateway.js";
import type { UserDevice, UserDeviceGateway } from "./user-device-protocol.js";

export const HOST_COMPUTER_DEVICE_ID = "this-computer";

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

  // Approvals count from when access was turned on, so turning it off and on asks again.
  async function enabledSince() {
    const settings = await prisma.deploymentSettings.findUnique({
      where: { id: "default" },
      select: { computerHost: true, computerHostEnabledAt: true, updatedAt: true },
    });
    if (settings?.computerHost !== "this-mac") return null;
    // No stamp yet: count from the last settings write, as approvals did before this column.
    return settings.computerHostEnabledAt ?? settings.updatedAt;
  }

  async function hostDevice(): Promise<UserDevice | null> {
    if (!(await enabledSince())) {
      lastPlatform = undefined;
      return null;
    }
    try {
      let environment: HostComputerEnvironment | undefined;
      for await (const value of host.stream<HostComputerEnvironment>(
        { method: "environment", botId: HOST_COMPUTER_DEVICE_ID },
        AbortSignal.timeout(5_000),
      ))
        environment = value;
      if (environment) lastPlatform = environment.platform;
      return environment
        ? {
            deviceId: HOST_COMPUTER_DEVICE_ID,
            name: "This computer",
            platform: environment.platform,
            screenOnly: true,
          }
        : null;
    } catch {
      // The desktop app is closed or access was revoked on it.
      return null;
    }
  }

  return {
    async connected(userId, deviceId) {
      if (deviceId === HOST_COMPUTER_DEVICE_ID) return hostDevice();
      const paired = await devices?.connected(userId, deviceId);
      return paired ?? (deviceId === undefined ? hostDevice() : null);
    },
    async list(userId) {
      const paired = (await devices?.list(userId)) ?? [];
      const local = await hostDevice();
      const platform = local?.platform ?? lastPlatform;
      return platform
        ? [
            ...paired,
            {
              deviceId: HOST_COMPUTER_DEVICE_ID,
              name: "This computer",
              platform,
              connected: Boolean(local),
              screenOnly: true,
              bound: Boolean(local) && !paired.some((device) => device.bound),
            },
          ]
        : paired;
    },
    async pairedSince(userId, deviceId) {
      if (deviceId === HOST_COMPUTER_DEVICE_ID) return enabledSince();
      if (deviceId !== undefined) return devices?.pairedSince(userId, deviceId) ?? null;
      // Approvals are not keyed by device, so a fresh grant on this computer also
      // re-asks for ones recorded while a paired computer was the cutoff.
      const paired = (await devices?.pairedSince(userId)) ?? null;
      const hostSince = await enabledSince();
      if (!paired || !hostSince) return paired ?? hostSince;
      return paired.getTime() > hostSince.getTime() ? paired : hostSince;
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
      if (
        request.method !== "screenCheck" &&
        request.method !== "screenObserve" &&
        request.method !== "screenAct" &&
        request.method !== "screenWatch"
      )
        throw new Error("Only screen control reaches this computer this way");
      if (!(await enabledSince())) throw new UserDeviceOfflineError();
      yield* host.stream<T>(request, signal);
    },
  };
}
