import type { PhoneAlarmOperation } from "@rakazo/contracts";
import { expect, it, vi } from "vitest";
import { preparePhoneAlarm } from "./phone-alarms";

const native = vi.hoisted(() => ({
  authorize: vi.fn(),
  setAlarm: vi.fn(),
  startTimer: vi.fn(),
  list: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock("expo-modules-core", () => ({ requireOptionalNativeModule: () => native }));

const id = "0B7E4C1A-52F3-4E0B-9C55-3D2A1F6E8B90";
const wake: PhoneAlarmOperation = {
  action: "set_alarm",
  input: { hour: 7, minute: 0, label: "Wake up" },
};
const cancel: PhoneAlarmOperation = {
  action: "cancel_alarm",
  input: { id, alarm: "Wake up, 7:00" },
};

async function serve(operation: PhoneAlarmOperation, android: boolean) {
  const prepared = await preparePhoneAlarm(operation, android);
  return "status" in prepared ? prepared : prepared.perform();
}

it("sets an iPhone alarm only when performed, once the owner allowed it", async () => {
  native.authorize.mockResolvedValueOnce(null);
  expect(await preparePhoneAlarm(wake, false)).toEqual({ status: "unsupported" });
  native.authorize.mockResolvedValueOnce(false);
  expect(await preparePhoneAlarm(wake, false)).toEqual({ status: "denied" });
  native.authorize.mockResolvedValue(true);
  native.setAlarm.mockResolvedValue(id);
  const prepared = await preparePhoneAlarm(wake, false);
  expect(native.setAlarm).not.toHaveBeenCalled();
  expect("perform" in prepared && (await prepared.perform())).toEqual({
    status: "ok",
    data: { id },
  });
  expect(native.setAlarm).toHaveBeenCalledExactlyOnceWith(7, 0, "Wake up");
});

it("cancels only an iPhone alarm that is still set", async () => {
  native.authorize.mockResolvedValue(true);
  native.list.mockResolvedValueOnce([]);
  expect(await serve(cancel, false)).toEqual({ status: "unavailable" });
  expect(native.cancel).not.toHaveBeenCalled();
  native.list.mockResolvedValueOnce([{ id, hour: 7, minute: 0 }]);
  expect(await serve(cancel, false)).toEqual({ status: "ok", data: { id } });
  expect(native.cancel).toHaveBeenCalledWith(id);
});

it("never claims that Android's Clock app saved the request", async () => {
  const timer: PhoneAlarmOperation = {
    action: "start_timer",
    input: { seconds: 1200, label: "Pasta" },
  };
  native.startTimer.mockReturnValueOnce(true);
  expect(await serve(timer, true)).toEqual({ status: "ok", data: { checkClockApp: true } });
  native.startTimer.mockReturnValueOnce(false);
  expect(await serve(timer, true)).toEqual({ status: "unsupported" });
  expect(await serve(cancel, true)).toEqual({ status: "unsupported" });
});
