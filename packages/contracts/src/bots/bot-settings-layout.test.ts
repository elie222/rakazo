import { describe, expect, it } from "vitest";
import type { ComputerMode } from "../computers/computer.js";
import { BOT_COMPUTER_MODES } from "./bot-settings-layout.js";

describe("bot settings layout", () => {
  it("offers Team before Private using valid computer modes", () => {
    const modes: readonly ComputerMode[] = BOT_COMPUTER_MODES;
    expect(modes).toEqual(["team", "dedicated"]);
  });
});
