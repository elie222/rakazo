import { describe, expect, it } from "vitest";
import { createBoatClient } from "./boat-client.js";

describe("createBoatClient lazy SDK loading", () => {
  it("clears the cached Boat SDK promise when loading fails so later calls can retry", async () => {
    let attempts = 0;
    const client = createBoatClient({
      apiKey: "fake-boat-key",
      loadSdk: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient load failure");
        return {
          Configuration: class {
            constructor(public config: unknown) {}
          },
          BoatApi: class {
            async get() {
              return { id: "sbx-1", status: "running" };
            }
          },
        } as never;
      },
    });

    await expect(client.get({ sandboxId: "sbx-1" })).rejects.toThrow("transient load failure");
    await expect(client.get({ sandboxId: "sbx-1" })).resolves.toEqual({
      id: "sbx-1",
      status: "running",
    });
    expect(attempts).toBe(2);
  });
});
