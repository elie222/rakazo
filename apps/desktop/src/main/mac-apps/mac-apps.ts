import { randomUUID } from "node:crypto";
import type {
  RakazoDesktopMacAppFailure,
  RakazoDesktopMacAppRequest,
  RakazoDesktopMacAppResponse,
} from "@rakazo/contracts";
import { NATIVE_CALENDAR_WINDOW_MS } from "@rakazo/contracts";
import type { WebContents } from "electron";
import type { IpcCaller } from "../ipc/ipc.js";
import type { MacHelperAnswer } from "./mac-helper.js";

type MacAppPrompt = { title: string; detail: string; action: string };

/** What a handler may use. Both reach only the app and window the request came for. */
export interface MacAppContext {
  /** Runs one of this app's commands in the helper. */
  helper: (command: string, input?: unknown) => Promise<MacHelperAnswer>;
  /** The native confirmation over the app window: true only when the person picks `action`. */
  confirm: (prompt: MacAppPrompt) => Promise<boolean>;
}

type MacAppPrepared =
  | { perform: () => Promise<RakazoDesktopMacAppResponse> }
  | RakazoDesktopMacAppFailure;

/**
 * One of the Mac's own apps. `prepare` validates the server's operation again, asks macOS for
 * access and the person for confirmation, and returns the work `perform` runs after the server
 * hands this app the request.
 */
export interface MacAppHandler {
  prepare: (operation: unknown, context: MacAppContext) => Promise<MacAppPrepared>;
}

export type MacAppHandlers = Record<RakazoDesktopMacAppRequest["kind"], MacAppHandler>;

export const ok = (data: unknown) => ({ status: "ok", data }) as const;
export const UNAVAILABLE = { status: "unavailable" } as const;

/** The result contract's limit for names and titles; the Mac's own can run longer. */
const LABEL_MAX = 512;
export const cut = (value: unknown) =>
  typeof value === "string" ? value.slice(0, LABEL_MAX) : value;

/** How a confirmation names a calendar or list: its name, then its account on the next line. */
export const accountLabel = ({ name, accountName }: { name: string; accountName: string }) =>
  accountName ? `${name}\n${accountName}` : name;

/**
 * What a handler answers for a helper failure. A write the helper may have saved before it
 * failed is uncertain, never a clean failure.
 */
export function helperFailure(
  answer: MacHelperAnswer & { ok: false },
  write = false,
): RakazoDesktopMacAppFailure {
  if (answer.error === "denied") return { status: "denied" };
  return { status: write && answer.error === "failed" ? "uncertain" : "unavailable" };
}

/**
 * Prepared requests wait for the page to claim them from the server. Each ticket runs once, for
 * the page that prepared it, within the server's request window.
 */
export function createMacApps(deps: {
  handlers: Record<string, MacAppHandler>;
  helper: (kind: string, command: string, input: unknown) => Promise<MacHelperAnswer>;
  confirm: (sender: WebContents, prompt: MacAppPrompt) => Promise<boolean>;
  /** Asked again after the confirmation, since the window can move to another server meanwhile. */
  stillFromApp: (event: IpcCaller) => boolean;
  report: (error: unknown) => void;
}) {
  const tickets = new Map<
    string,
    { page: IpcCaller; perform: () => Promise<RakazoDesktopMacAppResponse>; expiresAt: number }
  >();

  return {
    async prepare(
      event: IpcCaller,
      request: unknown,
    ): Promise<{ ticket: string } | RakazoDesktopMacAppFailure> {
      const { kind, operation } = (request ?? {}) as { kind?: unknown; operation?: unknown };
      if (typeof kind !== "string" || !Object.hasOwn(deps.handlers, kind))
        return { status: "unsupported" };
      const expiresAt = Date.now() + NATIVE_CALENDAR_WINDOW_MS;
      let prepared: MacAppPrepared;
      try {
        prepared = await deps.handlers[kind]!.prepare(operation, {
          helper: (command, input) => deps.helper(kind, command, input),
          confirm: async (prompt) =>
            Date.now() < expiresAt &&
            deps.stillFromApp(event) &&
            deps.confirm(event.sender, prompt),
        });
      } catch (error) {
        deps.report(error);
        return UNAVAILABLE;
      }
      if (!("perform" in prepared)) return prepared;
      if (Date.now() >= expiresAt || !deps.stillFromApp(event)) return UNAVAILABLE;
      const ticket = randomUUID();
      AbortSignal.timeout(Math.max(1, expiresAt - Date.now())).addEventListener("abort", () =>
        tickets.delete(ticket),
      );
      tickets.set(ticket, {
        page: event,
        perform: prepared.perform,
        expiresAt,
      });
      return { ticket };
    },

    async perform(event: IpcCaller, ticket: unknown): Promise<RakazoDesktopMacAppResponse> {
      const entry = typeof ticket === "string" ? tickets.get(ticket) : undefined;
      if (!entry) return UNAVAILABLE;
      tickets.delete(ticket as string);
      if (
        entry.page.sender !== event.sender ||
        entry.page.senderFrame !== event.senderFrame ||
        !deps.stillFromApp(entry.page) ||
        entry.expiresAt <= Date.now()
      )
        return UNAVAILABLE;
      try {
        return await entry.perform();
      } catch (error) {
        // Handlers answer their own failures; this one may have stopped partway through a write.
        deps.report(error);
        return { status: "uncertain" };
      }
    },
  };
}
