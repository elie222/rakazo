import { describe, expect, it, vi } from "vitest";

const { createLarkAdapter } = vi.hoisted(() => ({
  createLarkAdapter: vi.fn(),
}));

vi.mock("./lark-adapter.js", () => ({
  createLarkAdapter,
}));

import { LazyLarkAdapter } from "./lazy-adapter.js";
import { Domain } from "./thread-id.js";

describe("LazyLarkAdapter", () => {
  it("clears the cached load promise after an initialization failure so later calls retry", async () => {
    const initialize = vi.fn(async () => {});
    createLarkAdapter
      .mockRejectedValueOnce(new Error("transient network failure"))
      .mockResolvedValueOnce({
        userName: "lark-bot",
        botUserId: "ou_1",
        initialize,
      });

    const adapter = new LazyLarkAdapter({
      appId: "app-1",
      appSecret: "secret-1",
      verificationToken: "test-token",
      encryptKey: "",
      domain: Domain.Feishu,
    });

    await expect(adapter.initialize({} as never)).rejects.toThrow("transient network failure");
    await expect(adapter.initialize({} as never)).resolves.toBeUndefined();
    expect(createLarkAdapter).toHaveBeenCalledTimes(2);
    expect(initialize).toHaveBeenCalledTimes(1);
  });
});
