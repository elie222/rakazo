import * as Appstream from "@alicloud/appstream-center20210218";
import * as Ecd from "@alicloud/ecd20200930";
import { SandboxRateLimitError, SandboxUnresponsiveError } from "@rakazo/adapter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WuyingOpenApi } from "./wuying-openapi.js";

const EcdClient = (Ecd.default.default ?? Ecd.default) as typeof Ecd.default.default;
const AppstreamClient = (Appstream.default.default ??
  Appstream.default) as typeof Appstream.default.default;

const api = () =>
  new WuyingOpenApi({
    accessKeyId: "fake-key-id",
    accessKeySecret: "fake-secret",
    regionId: "cn-hangzhou",
  });
const signal = () => new AbortController().signal;
afterEach(() => vi.restoreAllMocks());

describe("Wuying official SDK control plane", () => {
  it("retries a failed client construction and caches the successful load", async () => {
    const construct = vi.spyOn(EcdClient.prototype, "checkConfig").mockImplementationOnce(() => {
      throw new Error("SDK setup failed");
    });
    const call = vi.spyOn(EcdClient.prototype, "callApi").mockResolvedValue({
      body: { Desktops: [{ DesktopId: "ecd-fake", DesktopStatus: "Running" }] },
    });
    const client = api();
    expect(await client.desktopStatus("ecd-fake", signal())).toBe("Running");
    expect(await client.desktopStatus("ecd-fake", signal())).toBe("Running");
    expect(construct).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("uses official request serialization and reads SDK response models for all four calls", async () => {
    const desktop = vi.spyOn(EcdClient.prototype, "callApi").mockResolvedValue({
      body: { Desktops: [{ DesktopId: "ecd-fake", DesktopStatus: "Running" }] },
    });
    const login = vi.spyOn(AppstreamClient.prototype, "callApi").mockResolvedValue({
      body: { AuthModel: { AuthCode: "fake-once" } },
    });
    const client = api();
    expect(await client.desktopStatus("ecd-fake", signal())).toBe("Running");
    expect(desktop.mock.calls[0]?.[0]).toMatchObject({ action: "DescribeDesktops" });
    expect(desktop.mock.calls[0]?.[1].query).toMatchObject({
      "DesktopId.1": "ecd-fake",
      RegionId: "cn-hangzhou",
    });
    desktop.mockResolvedValue({ body: {} });
    await client.startDesktop("ecd-fake", signal());
    await client.stopDesktop("ecd-fake", signal());
    expect(desktop.mock.calls.slice(1).map(([params]) => params.action)).toEqual([
      "StartDesktops",
      "StopDesktops",
    ]);
    expect(await client.authCode("fake-user", signal())).toBe("fake-once");
    expect(login.mock.calls[0]?.[0]).toMatchObject({ action: "GetAuthCode" });
    expect(login.mock.calls[0]?.[1].body).toMatchObject({ EndUserId: "fake-user" });
    expect(desktop.mock.calls[0]?.[2]).toMatchObject({
      connectTimeout: 15000,
      readTimeout: 15000,
      autoretry: false,
    });
    expect(await client.desktopStatus("missing", signal())).toBeNull();
  });

  it("never propagates SDK errors or response bodies containing credentials", async () => {
    const call = vi.spyOn(EcdClient.prototype, "callApi").mockRejectedValue({
      code: "fake-secret",
      message: "fake-key-id",
      data: { AuthCode: "fake-once" },
    });
    await expect(api().startDesktop("ecd-fake", signal())).rejects.toEqual(
      new SandboxUnresponsiveError("Wuying StartDesktops failed"),
    );
    call.mockRejectedValue({ code: "Throttling.User", data: "fake-secret" });
    await expect(api().startDesktop("ecd-fake", signal())).rejects.toBeInstanceOf(
      SandboxRateLimitError,
    );
    call.mockRejectedValue({ code: "InvalidAccessKeyId.NotFound", data: "fake-secret" });
    await expect(api().desktopStatus("ecd-fake", signal())).rejects.toThrow(
      /^Wuying DescribeDesktops: the AccessKey was refused$/,
    );
    call.mockRejectedValue({ code: "Forbidden.RAM", statusCode: 403 });
    await expect(api().startDesktop("ecd-fake", signal())).rejects.toThrow(
      "Wuying StartDesktops: the AccessKey is not allowed this action",
    );
    call.mockRejectedValue({ code: "InvalidDesktop.NotFound" });
    await expect(api().desktopStatus("ecd-fake", signal())).rejects.toMatchObject({
      name: "SandboxNotFoundError",
    });
    const login = vi.spyOn(AppstreamClient.prototype, "callApi").mockResolvedValue({ body: {} });
    await expect(api().authCode("fake-user", signal())).rejects.toThrow("no screen login code");
    expect(login).toHaveBeenCalledOnce();
  });

  it("honours cancellation before dispatch and while awaiting the bounded SDK call", async () => {
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const call = vi
      .spyOn(EcdClient.prototype, "callApi")
      .mockImplementation(() => new Promise(() => {}));
    await expect(api().startDesktop("ecd-fake", controller.signal)).rejects.toThrow("cancelled");
    expect(call).not.toHaveBeenCalled();
    const pending = new AbortController();
    const request = api().startDesktop("ecd-fake", pending.signal);
    await vi.waitFor(() => expect(call).toHaveBeenCalledOnce());
    pending.abort(new Error("cancelled"));
    await expect(request).rejects.toThrow("cancelled");
  });
  it("reads the end user's gateway token, and issues a two-week one when it needs another", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const day = 24 * 60 * 60 * 1_000;
    const login = vi.spyOn(AppstreamClient.prototype, "callApi").mockResolvedValue({
      body: { AccessToken: "fake-current", ExpiresAt: Date.now() + 10 * day },
    });
    expect(await api().gatewayToken("ecd-fake", "fake-user", signal())).toEqual({
      token: "fake-current",
      renewAt: Date.now() + 3 * day,
    });
    expect(login.mock.calls.map(([params]) => params.action)).toEqual([
      "GetLatestThirdAppAccessToken",
    ]);
    // The end user is named by the convenience account, never a WyId.
    const asked = {
      EndUserId: "fake-user",
      Resource: JSON.stringify({ ResourceId: "ecd-fake", ResourceType: "DESKTOP" }),
    };
    expect(login.mock.calls[0]?.[1].body).toEqual(asked);

    // Its own token is kept even when Wuying's clock runs a little ahead.
    login.mockClear().mockResolvedValue({
      body: { AccessToken: "fake-own", ExpiresAt: Date.now() + 14 * day + 5 * 60_000 },
    });
    expect(await api().gatewayToken("ecd-fake", "fake-user", signal())).toMatchObject({
      token: "fake-own",
    });
    expect(login).toHaveBeenCalledTimes(1);

    const issued = { body: { AccessToken: "fake-issued", ExpiresAt: Date.now() + 14 * day } };
    // None yet, one in its last week, and one issued elsewhere for months all get a new one.
    for (const current of [
      Promise.reject({ code: "AccessToken.NotFound", statusCode: 404 }),
      Promise.resolve({ body: { AccessToken: "fake-old", ExpiresAt: Date.now() + 6 * day } }),
      Promise.resolve({ body: { AccessToken: "fake-long", ExpiresAt: Date.now() + 180 * day } }),
    ]) {
      login.mockClear().mockReturnValueOnce(current).mockResolvedValueOnce(issued);
      const expires = Date.now() + 14 * day;
      issued.body.ExpiresAt = expires;
      let handed = false;
      const token = api()
        .gatewayToken("ecd-fake", "fake-user", signal())
        .finally(() => {
          handed = true;
        });
      // Part of the gateway refuses a token for a moment after it is issued, so it is held back.
      await vi.advanceTimersByTimeAsync(2_900);
      expect(handed).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(await token).toEqual({ token: "fake-issued", renewAt: expires - 7 * day });
      expect(login.mock.calls.map(([params]) => params.action)).toEqual([
        "GetLatestThirdAppAccessToken",
        "CreateThirdAppAccessToken",
      ]);
      expect(login.mock.calls[1]?.[1].body).toEqual({ ...asked, Expiration: 14 * 24 * 60 * 60 });
    }
  });

  it("never issues a second gateway token when issuing one fails", async () => {
    const login = vi
      .spyOn(AppstreamClient.prototype, "callApi")
      .mockRejectedValueOnce({ code: "AccessToken.NotFound" })
      .mockRejectedValue({ code: "ServiceUnavailable" });
    await expect(api().gatewayToken("ecd-fake", "fake-user", signal())).rejects.toThrow(
      "CreateThirdAppAccessToken failed",
    );
    expect(login).toHaveBeenCalledTimes(2);
    login.mockReset().mockRejectedValue({ code: "Forbidden", statusCode: 403 });
    await expect(api().gatewayToken("ecd-fake", "fake-user", signal())).rejects.toThrow(
      "Wuying GetLatestThirdAppAccessToken: the AccessKey is not allowed this action",
    );
  });

  it("asks a read once more after an unexplained failure, but never repeats a start", async () => {
    const login = vi
      .spyOn(AppstreamClient.prototype, "callApi")
      .mockRejectedValueOnce({ code: "ServiceUnavailable" })
      .mockResolvedValue({ body: { AuthModel: { AuthCode: "fake-once" } } });
    expect(await api().authCode("fake-user", signal())).toBe("fake-once");
    expect(login).toHaveBeenCalledTimes(2);
    const start = vi
      .spyOn(EcdClient.prototype, "callApi")
      .mockRejectedValue({ code: "ServiceUnavailable" });
    await expect(api().startDesktop("ecd-fake", signal())).rejects.toThrow("StartDesktops failed");
    expect(start).toHaveBeenCalledOnce();
  });
});
