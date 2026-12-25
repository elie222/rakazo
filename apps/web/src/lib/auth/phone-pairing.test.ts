import { afterEach, describe, expect, it, vi } from "vitest";
import { listPairedPhones, revokeAllPairedPhones, revokePairedPhone } from "./phone-pairing";

function makeResponse(status: number) {
  const cancel = vi.fn().mockResolvedValue(undefined);
  const response = {
    ok: status >= 200 && status < 300,
    status,
    body: { cancel },
  } as unknown as Response;
  return { response, cancel };
}

describe("phone-pairing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cancels unread response body on 404 in listPairedPhones", async () => {
    const { response, cancel } = makeResponse(404);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

    await expect(listPairedPhones()).resolves.toEqual([]);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels unread response body on success in revokePairedPhone", async () => {
    const { response, cancel } = makeResponse(200);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

    await expect(revokePairedPhone("session-1")).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels unread response body on success in revokeAllPairedPhones", async () => {
    const { response, cancel } = makeResponse(200);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(response);

    await expect(revokeAllPairedPhones()).resolves.toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});
