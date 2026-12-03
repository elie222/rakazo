import type { ComputerSize, ComputerSizeSetting } from "@rakazo/contracts";
import { SANDBOX_SIZE_HOURLY_COST_MICROS } from "@rakazo/contracts/billing";
import { ComputerSizeSchema, pickComputerSize } from "@rakazo/contracts/computer";
import type { UserDeviceRequest } from "@rakazo/core/user-device-client";
import { listUserDevicesWith, removeUserDeviceWith } from "@rakazo/core/user-device-client";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { accountRequest, reply, rpc } from "../api/client.ts";

const account = { space: null } as const;
const scope = "account";
const sizeNames: Record<ComputerSize, string> = {
  standard: "Standard",
  large: "Large",
  xlarge: "Extra large",
};

function sizeLabel(size: ComputerSize): string {
  const cost = SANDBOX_SIZE_HOURLY_COST_MICROS;
  const times = cost[size] / cost.standard;
  return size === "standard" ? sizeNames[size] : `${sizeNames[size]} (uses ${times}× hours)`;
}

function sizeView(setting: ComputerSizeSetting | null): Result<"accountComputerSize"> {
  return {
    loaded: true,
    available: setting !== null,
    canManage: setting?.canManage ?? false,
    size: setting?.size ?? "",
    label: setting?.size ? sizeLabel(setting.size) : "",
    options: setting
      ? ComputerSizeSchema.options.map((id) => ({
          id,
          label: sizeLabel(id),
          upgrade: pickComputerSize(id, setting).kind === "upgrade",
        }))
      : [],
  };
}

function deviceRequest(store: Store): UserDeviceRequest {
  return async (path, method) => {
    const response = await accountRequest(store, path, { method });
    return {
      ok: response.ok,
      status: response.status,
      readBody: () => response.json(),
    };
  };
}

export const computersSources: Pick<
  Sources,
  "accountComputerSize" | "saveAccountComputerSize" | "pairedComputers" | "removePairedComputer"
> = {
  accountComputerSize: async (_args, store) =>
    sizeView(await rpc(store, "cloudComputers/size/get", { scope }, account)),

  saveAccountComputerSize: ([size], store) =>
    reply(async () => {
      await rpc(
        store,
        "cloudComputers/size/set",
        { scope, size: ComputerSizeSchema.parse(size) },
        account,
      );
    }),

  pairedComputers: async (_args, store) => ({
    loaded: true,
    devices: (
      await listUserDevicesWith(deviceRequest(store), "Could not load paired computers.")
    ).map((device) => ({ id: device.deviceId, name: device.name, connected: device.connected })),
  }),

  removePairedComputer: ([id], store) =>
    reply(async () => {
      await removeUserDeviceWith(deviceRequest(store), id, "Could not remove the computer.");
    }),
};
