import { describe, expect, it, vi } from "vitest";
import { flooComputer } from "./floo-computer.js";

const fromName = vi.fn(async () => ({}));
vi.mock("floo-sandbox", () => ({
  FlooClient: class {
    apps = { fromName };
    images = { fromRegistry: () => ({}) };
    sandboxes = {
      create: async () => {
        throw new Error("stop after the app lookup");
      },
    };
  },
}));

describe("floo computer descriptor", () => {
  it("files sandboxes under the app FLOO_COMPUTER_APP names", async () => {
    const provider = await flooComputer.create({ flooApiKey: "key", flooComputerApp: "measure" });
    await expect(
      provider.provision(
        { botId: "bot-a", homePath: "/h" },
        {
          operationId: "operation",
          traceId: "trace",
          spaceId: "space",
          userId: "user",
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toThrow("stop after the app lookup");
    expect(fromName).toHaveBeenCalledWith("measure", { createIfMissing: true });
  });
});
