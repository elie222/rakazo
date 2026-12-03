import type { ComputerSize, ComputerSizeSetting } from "@rakazo/contracts";
import { SANDBOX_SIZE_HOURLY_COST_MICROS } from "@rakazo/contracts/billing";
import {
  ComputerSizeSchema,
  computerSizeOptions,
  pickComputerSize,
  SAME_AS_ACCOUNT_SIZE,
} from "@rakazo/contracts/computer";
import type { UserDeviceRequest } from "@rakazo/core/user-device-client";
import { listUserDevicesWith, removeUserDeviceWith } from "@rakazo/core/user-device-client";
import type { Result, Sources, Store } from "../../app.contract.d.ts";
import { accountRequest, reply, rpc } from "../api/client.ts";

const computerScope = (spaceId: string) => (spaceId ? "space" : "account");
const accountSizeLabel = "Same as yours";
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

function sizeView(spaceId: string, setting: ComputerSizeSetting | null): Result<"computerSize"> {
  const inherited = spaceId ? SAME_AS_ACCOUNT_SIZE : "";
  const size = setting?.size ?? inherited;
  const scope = computerScope(spaceId);
  return {
    loaded: true,
    spaceId,
    available: setting !== null,
    canManage: setting?.canManage ?? false,
    size,
    label: setting?.size ? sizeLabel(setting.size) : spaceId ? accountSizeLabel : "",
    options: setting
      ? computerSizeOptions(scope).map((id) => ({
          id,
          label: id === SAME_AS_ACCOUNT_SIZE ? accountSizeLabel : sizeLabel(id),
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
  "computerSize" | "saveComputerSize" | "pairedComputers" | "removePairedComputer"
> = {
  computerSize: async ([spaceId], store) => {
    const scope = computerScope(spaceId);
    const setting = await rpc(
      store,
      "cloudComputers/size/get",
      { scope },
      { space: spaceId || null },
    );
    return sizeView(spaceId, setting);
  },

  saveComputerSize: ([spaceId, value], store) =>
    reply(async () => {
      const scope = computerScope(spaceId);
      const size =
        spaceId && value === SAME_AS_ACCOUNT_SIZE ? null : ComputerSizeSchema.parse(value);
      await rpc(store, "cloudComputers/size/set", { scope, size }, { space: spaceId || null });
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
