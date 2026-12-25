import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();

vi.mock("../windows/app-window.js", () => ({
  PROBE_TIMEOUT_MS: 5_000,
  ServerUnavailable: class ServerUnavailable extends Error {},
  serverProbeSession: () => ({ fetch: fetchMock }),
}));

import { probeDocument, probeServer } from "./probe-server.js";

function makeResponse(status: number) {
  const cancel = vi.fn().mockResolvedValue(undefined);
  return {
    response: {
      status,
      ok: status >= 200 && status < 300,
      body: { cancel },
    },
    cancel,
  };
}

describe("probe-server response body cancellation", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("cancels the response body when probeServer receives a 3xx redirect", async () => {
    const { response, cancel } = makeResponse(302);
    fetchMock.mockResolvedValueOnce(response);

    const result = await probeServer("https://example.com");

    expect(result.ok).toBe(false);
    expect(result.status).toBe(302);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels the response body when probeServer receives a non-OK status", async () => {
    const { response, cancel } = makeResponse(500);
    fetchMock.mockResolvedValueOnce(response);

    const result = await probeServer("https://example.com");

    expect(result.ok).toBe(false);
    expect(result.status).toBe(500);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels the response body in probeDocument on OK and error responses", async () => {
    const okCase = makeResponse(200);
    fetchMock.mockResolvedValueOnce(okCase.response);

    const okResult = await probeDocument("https://example.com");
    expect(okResult).toBeNull();
    expect(okCase.cancel).toHaveBeenCalledTimes(1);

    const errCase = makeResponse(503);
    fetchMock.mockResolvedValueOnce(errCase.response);

    const errResult = await probeDocument("https://example.com");
    expect(errResult).toBeInstanceOf(Error);
    expect(errCase.cancel).toHaveBeenCalledTimes(1);
  });
});
