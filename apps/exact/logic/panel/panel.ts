import { COMPUTER_SCREEN_PATH } from "@rakazo/contracts/content-security-policy";
import { embeddableScreenUrl } from "@rakazo/core/computer-screen-url";
import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc, serverBase } from "../api/client.ts";

type Computer = Result<"computer">;

const STATE_LABEL: Record<string, string> = {
  stopped: "Asleep",
  booting: "Starting…",
  running: "Running",
  suspended: "Asleep",
  error: "Needs attention",
};

export const panelSources: Pick<
  Sources,
  "computer" | "liveComputerScreen" | "startComputer" | "stopComputer"
> = {
  // The bot's computer: its state, and a still of its screen while it runs.
  computer: async ([botId], store): Promise<Computer> => {
    const status = await rpc(store, "computer/status", { botId });
    const running = status.state === "running";
    const preview =
      running && status.screenAvailable ? await rpc(store, "computer/preview", { botId }) : null;
    return {
      state: status.state,
      label: STATE_LABEL[status.state] ?? status.state,
      running,
      screen: preview?.image ?? "",
      screenAvailable: running && status.screenAvailable === true,
    };
  },

  liveComputerScreen: async ([botId, spaceId], store) => {
    const screen = await rpc(
      store,
      "computer/screenUrl",
      { botId, preview: true, viewOnly: true },
      { space: spaceId },
    );
    const base = serverBase(store);
    const url = embeddableScreenUrl(screen.url, base);
    if (url || !screen.url || !screen.singleUseSignIn) return { loaded: true, url: url ?? "" };
    // A single-use screen can be drawn by the server's embedded page. Its login stays in the fragment.
    try {
      const issued = new URL(screen.url);
      if (issued.protocol === "https:" || issued.protocol === "http:")
        return { loaded: true, url: "" };
      const viewer = new URL(COMPUTER_SCREEN_PATH, base);
      viewer.hash = issued.searchParams.toString();
      return { loaded: true, url: viewer.toString() };
    } catch {
      return { loaded: true, url: "" };
    }
  },

  startComputer: ([botId], store) =>
    reply(async () => {
      await rpc(store, "computer/boot", { botId });
    }),

  stopComputer: ([botId], store) =>
    reply(async () => {
      await rpc(store, "computer/stop", { botId });
    }),
};
