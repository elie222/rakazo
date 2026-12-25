import { afterEach, describe, expect, it, vi } from "vitest";
import { requestAsSession } from "./session-request";

const RECORD = {
  apiBase: "https://app.example.com",
  token: "session-token",
  headers: {},
};

function streamedResponse(overrides: { url?: string; redirected?: boolean }): {
  response: Response;
  cancel: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ cancel }), { status: 200 });
  if (overrides.url !== undefined) {
    Object.defineProperty(response, "url", { value: overrides.url });
  }
  if (overrides.redirected !== undefined) {
    Object.defineProperty(response, "redirected", { value: overrides.redirected });
  }
  return { response, cancel };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("requestAsSession", () => {
  it("cancels the response body when a redirect changes the origin", async () => {
    const { response, cancel } = streamedResponse({
      url: "https://other.example.com/rpc/test",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const read = vi.fn();

    await expect(requestAsSession(RECORD, "/rpc/test", "{}", read)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });

  it("cancels the response body when a redirect changes the path", async () => {
    const { response, cancel } = streamedResponse({
      url: "https://app.example.com/login",
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const read = vi.fn();

    await expect(requestAsSession(RECORD, "/rpc/test", "{}", read)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });

  it("cancels the response body when response.redirected is true without a response url", async () => {
    const { response, cancel } = streamedResponse({
      url: "",
      redirected: true,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    const read = vi.fn();

    await expect(requestAsSession(RECORD, "/rpc/test", "{}", read)).resolves.toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(read).not.toHaveBeenCalled();
  });
});
