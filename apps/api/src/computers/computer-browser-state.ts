import { wakeableComputerRef } from "@rakazo/adapters";
import type { Actor, ComputerBrowserState } from "@rakazo/contracts";
import { ComputerBrowserStateSchema } from "@rakazo/contracts";
import { createRepos } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import type { RouterDeps } from "../router.js";
import { computerScreenContext, holdsComputerControl } from "./computer-control.js";

type BrowserStateDeps = Pick<RouterDeps, "prisma" | "sandbox">;
type StoredComputer = NonNullable<
  Awaited<ReturnType<ReturnType<typeof createRepos>["getBot"]>>["computer"]
>;

export const NO_BROWSER_STATE: ComputerBrowserState = {
  available: false,
  tabs: [],
  window: null,
  screen: null,
};

/**
 * Who may read what the bot's browser shows: the computer's owner, or the person driving its
 * screen. Watchers in a shared Space see the screen but not this list of addresses.
 */
export function mayReadBrowserState(computer: StoredComputer, botId: string, actor: Actor) {
  return computer.userId === actor.userId || holdsComputerControl(computer, botId, actor);
}

/**
 * Side panel lab: the bot's browser tabs and window, for the panel's address bar. Read-only by
 * construction: it runs the page browser's fixed "tabs" command, which reads Chromium's debugging
 * list and the window geometry and never navigates, opens or starts anything. No caller input
 * reaches the computer. Anything that goes wrong reads as "no browser", so the panel shows the
 * plain desktop.
 */
export async function readComputerBrowserState(
  deps: BrowserStateDeps,
  actor: Actor,
  botId: string,
): Promise<ComputerBrowserState> {
  const bot = await createRepos(deps.prisma).getBot(actor, botId);
  const computer = bot.computer;
  if (!computer?.providerRef || computer.state !== "running") return NO_BROWSER_STATE;
  if (!mayReadBrowserState(computer, bot.id, actor)) return NO_BROWSER_STATE;
  if (!deps.sandbox.pageBrowser) return NO_BROWSER_STATE;
  try {
    const result: unknown = await deps.sandbox.pageBrowser(
      await wakeableComputerRef(deps.prisma, computer),
      { command: "tabs" },
      await computerScreenContext(deps.prisma, actor, computer.id, bot.id, "browser.state"),
    );
    return parseBrowserState(result);
  } catch (error) {
    getLogger().debug("computer.browser_state_unavailable", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return NO_BROWSER_STATE;
  }
}

/** The helper's answer, checked; an older computer image refuses "tabs" and reads as no browser. */
export function parseBrowserState(result: unknown): ComputerBrowserState {
  if (!result || typeof result !== "object" || (result as { ok?: unknown }).ok !== true) {
    return NO_BROWSER_STATE;
  }
  const { ok: _ok, ...rest } = result as Record<string, unknown>;
  const parsed = ComputerBrowserStateSchema.safeParse(rest);
  return parsed.success ? parsed.data : NO_BROWSER_STATE;
}
