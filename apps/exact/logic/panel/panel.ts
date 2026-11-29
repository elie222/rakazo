import type { Result, Sources } from "../../app.contract.d.ts";
import { reply, rpc } from "../api/client.ts";

type Computer = Result<"computer">;

const STATE_LABEL: Record<string, string> = {
  stopped: "Asleep",
  booting: "Starting…",
  running: "Running",
  suspended: "Asleep",
  error: "Needs attention",
};

export const panelSources: Pick<Sources, "computer" | "startComputer" | "stopComputer"> = {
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
    };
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
