import { USER_DEVICE_PATH } from "@rakazo/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { listUserDevices, removeUserDevice, renameUserDevice } from "./user-devices";

afterEach(() => vi.unstubAllGlobals());

it("reads and validates computers through the browser transport", async () => {
  const devices = [{ deviceId: "fixture-device", name: "Laptop", connected: true }];
  const fetchMock = vi.fn(async () => Response.json({ devices }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(listUserDevices()).resolves.toEqual(devices);
  expect(fetchMock).toHaveBeenCalledWith(USER_DEVICE_PATH, {
    signal: expect.any(AbortSignal),
  });
});

it("bounds browser list responses", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(" ".repeat(64 * 1024 + 1))),
  );
  await expect(listUserDevices()).rejects.toThrow("Could not load");
});

it("cancels the delete response and treats an absent computer as removed", async () => {
  const cancel = vi.fn();
  const fetchMock = vi.fn(
    async () => new Response(new ReadableStream({ cancel }), { status: 404 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  await expect(removeUserDevice("desk/pc")).resolves.toBeUndefined();
  expect(cancel).toHaveBeenCalledOnce();
  expect(fetchMock).toHaveBeenCalledWith(`${USER_DEVICE_PATH}/desk%2Fpc`, {
    method: "DELETE",
    signal: expect.any(AbortSignal),
  });
});

it("sends a rename as JSON and fails when the computer is gone", async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(renameUserDevice("desk/pc", "Studio Mac")).resolves.toBeUndefined();
  expect(fetchMock).toHaveBeenCalledWith(`${USER_DEVICE_PATH}/desk%2Fpc`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Studio Mac" }),
    signal: expect.any(AbortSignal),
  });
  await expect(renameUserDevice("desk/pc", "Studio Mac")).rejects.toThrow("Could not rename");
});
