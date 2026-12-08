import { describe, expect, it } from "vitest";
import { main } from "./main.js";

describe("login", () => {
  it("refuses an API key on the command line and points at the environment", async () => {
    await expect(main(["login", "--key", "rk_example_key"])).rejects.toThrow(
      /Do not pass an API key on the command line[\s\S]*RAKAZO_URL and RAKAZO_API_KEY/,
    );
  });
});
