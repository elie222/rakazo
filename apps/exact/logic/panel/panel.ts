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

function screenWebUrl(value: string | null | undefined): string {
  if (!value || !URL.canParse(value)) return "";
  const url = new URL(value);
  return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url.href
    : "";
}

export const panelSources: Pick<
  Sources,
  "computer" | "liveComputerScreen" | "screenConnection" | "startComputer" | "stopComputer"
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
    return {
      loaded: true,
      url: screenWebUrl(screen.url),
      externalUrl: screenWebUrl(screen.externalUrl),
    };
  },

  screenConnection: ([message]) => {
    try {
      const state: unknown = JSON.parse(message)?.rakazoScreen;
      return { ended: state === "failed" || state === "disconnected" };
    } catch {
      return { ended: false };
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
