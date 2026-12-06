import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../api/api", () => ({
  rpc: vi.fn(),
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => null,
  captureApiRequestContext: async () => ({}),
}));
vi.mock("../api/session", () => ({ currentSessionGeneration: () => 1 }));

import { queryClient } from "../query/query";
import { forgetComputerLoad } from "./computer-load";

const reading = { cpuPercent: 23, memUsedBytes: 1, memTotalBytes: 2 };

function loadKey(botId: string) {
  return ["server:http://api.test", "session:1", "space:", "computer/load", { botId }] as const;
}

describe("forgetComputerLoad", () => {
  beforeEach(() => {
    queryClient.clear();
  });

  it("drops that bot's cached reading and leaves another bot's", () => {
    queryClient.setQueryData(loadKey("bot-1"), reading);
    queryClient.setQueryData(loadKey("bot-2"), reading);
    forgetComputerLoad("bot-1");
    expect(queryClient.getQueryData(loadKey("bot-1"))).toBeNull();
    expect(queryClient.getQueryData(loadKey("bot-2"))).toEqual(reading);
  });
});
