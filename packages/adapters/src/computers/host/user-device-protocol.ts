import type { UserDeviceSummary } from "@rakazo/contracts";
import { z } from "zod";
import type { DesktopAction } from "../../devices/execution/desktop-observe-grant.js";
import type { HostComputerRequest } from "./host-computer-protocol.js";
import { hostComputerRequest } from "./host-computer-protocol.js";

export const userDeviceRevokeReason = z.enum(["session-ended"]);
/** Carries the revoke reason on a refused connection, which has no message to put it in. */
export const USER_DEVICE_REVOKED_HEADER = "x-rakazo-device-revoked";
export type UserDeviceRevokeReason = z.infer<typeof userDeviceRevokeReason>;

export const userDeviceServerMessage = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("request"),
    id: z.string().min(1).max(64),
    request: hostComputerRequest,
  }),
  z.object({ type: z.literal("cancel"), id: z.string().min(1).max(64) }),
  // "session-ended": the sign-in that paired it ended, so the next sign-in pairs again.
  z.object({ type: z.literal("revoked"), reason: userDeviceRevokeReason.optional() }),
]);

/** One HostComputerFrame per message, tagged with the request id. */
export const userDeviceClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("frame"), id: z.string().min(1).max(64), frame: z.unknown() }),
]);
export type UserDeviceClientMessage = z.infer<typeof userDeviceClientMessage>;

export interface UserDevice {
  deviceId: string;
  name: string;
  platform: string;
  /** Only its screen is offered: commands there already run as the bot's own computer. */
  screenOnly?: boolean;
}

export type UserComputerSummary = UserDeviceSummary & Pick<UserDevice, "screenOnly">;

/** How runs reach the requesting user's connected device, from any API or worker process. */
export interface UserDeviceGateway {
  /** The earliest-paired connected computer when omitted; an explicit unavailable id never falls back. */
  connected(userId: string, deviceId?: string): Promise<UserDevice | null>;
  /** Enrolled actions stay on the verified path even after the device revokes their grant. */
  desktopGrantRevision?(
    userId: string,
    deviceId: string,
    action: DesktopAction,
  ): Promise<string | null>;
  /** Whether another paired computer uses the verified write protocol, even while offline. */
  hasOtherVerifiedWriter?(userId: string, deviceId: string): Promise<boolean>;
  /** Paired, allowed computers, including connection status and the omitted-id binding. */
  list(userId: string): Promise<UserComputerSummary[]>;
  /** When the oldest device still paired was paired, connected or not; null when none is. */
  pairedSince(userId: string): Promise<Date | null>;
  /**
   * Streams HostComputerFrame values for one request. Throws when the device is offline,
   * revoked, or disconnects mid-request; a command is never retried after a lost response.
   * Pass `deviceId` to keep every request of one operation on the same computer.
   */
  request<T>(
    userId: string,
    request: HostComputerRequest,
    signal: AbortSignal,
    deviceId?: string,
  ): AsyncIterable<T>;
}
