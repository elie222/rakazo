import { randomUUID } from "node:crypto";
import type {
  RakazoDesktopMacAppFailure,
  RakazoDesktopMacAppRequest,
  RakazoDesktopMacAppResponse,
} from "@rakazo/contracts";
import { NATIVE_CALENDAR_WINDOW_MS, NATIVE_DEVICE_START_WINDOW_MS } from "@rakazo/contracts";
import type { IpcCaller } from "../ipc/ipc.js";
import type { MacAppConsent } from "./mac-app-consent.js";
import type { MacHelperAnswer } from "./mac-helper.js";

/** Strip control and line-break characters from untrusted labels. */
export const oneLine = (text: unknown) =>
  typeof text === "string" ? text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() : "";

/** What a handler may use. Reaches only the app and window the request came for. */
export interface MacAppContext {
  signal?: AbortSignal;
  /** Runs one of this app's commands in the helper. */
  helper: (command: string, input?: unknown) => Promise<MacHelperAnswer>;
  /** The native confirm before sending a text. Resolves true only when the person clicks Send. */
  confirmSend: (recipient: string, text: string) => Promise<boolean>;
}

type MacAppPrepared =
  | { perform: () => Promise<RakazoDesktopMacAppResponse> }
  | RakazoDesktopMacAppFailure;

/**
 * One of the Mac's own apps. `prepare` validates the server's operation again, asks macOS for
 * access, and returns the work `perform` runs after the server hands this app the request.
 */
export interface MacAppHandler {
  prepare: (operation: unknown, context: MacAppContext) => Promise<MacAppPrepared>;
}

export type MacAppHandlers = Record<RakazoDesktopMacAppRequest["kind"], MacAppHandler>;

export const ok = (data: unknown) => ({ status: "ok", data }) as const;
export const UNAVAILABLE = { status: "unavailable" } as const;
export const CANCELLED = { status: "cancelled" } as const;

/**
 * How long the Send confirm may stay open. The server gives up 115 seconds after it hands over a
 * write, so a late answer must never send; this leaves the send itself time to finish.
 */
export const SEND_CONFIRM_MS = 60_000;

/** The result contract's limit for names and titles; the Mac's own can run longer. */
const LABEL_MAX = 512;
export const cut = (value: unknown) =>
  typeof value === "string" ? value.slice(0, LABEL_MAX).replace(/[\uD800-\uDBFF]$/, "") : value;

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
  verifyClaim: (
    page: IpcCaller,
    request: unknown,
    ticket: string | undefined,
    signal: AbortSignal,
  ) => Promise<boolean>;
  helper: (
    kind: string,
    command: string,
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<MacHelperAnswer>;
  /** Checked again before running, since the window can move to another server meanwhile. */
  stillFromApp: (event: IpcCaller) => boolean;
  /** The server the page shows; consent is per server. */
  origin: (page: IpcCaller) => string | null;
  consent: Pick<MacAppConsent, "authorize" | "allows">;
  /** Closes the dialog when `signal` aborts. */
  confirmSend: (
    origin: string,
    recipient: string,
    text: string,
    signal: AbortSignal,
  ) => Promise<boolean>;
  report: (error: unknown) => void;
}) {
  const pending = new Map<string, { page: IpcCaller; controller: AbortController }>();
  const tickets = new Map<
    string,
    {
      page: IpcCaller;
      request: unknown;
      origin: string;
      kind: string;
      controller: AbortController;
      signal: AbortSignal;
      perform: () => Promise<RakazoDesktopMacAppResponse>;
      expiresAt: number;
    }
  >();

  return {
    cancel(event: IpcCaller, id: unknown) {
      if (typeof id !== "string") return;
      const entry = pending.get(id);
      if (entry?.page.sender === event.sender && entry.page.senderFrame === event.senderFrame)
        entry.controller.abort();
    },

    async prepare(
      event: IpcCaller,
      request: unknown,
    ): Promise<{ ticket: string } | RakazoDesktopMacAppFailure> {
      const {
        kind,
        operation,
        remainingMs = NATIVE_CALENDAR_WINDOW_MS,
      } = (request ?? {}) as { kind?: unknown; operation?: unknown; remainingMs?: unknown };
      if (typeof kind !== "string" || !Object.hasOwn(deps.handlers, kind))
        return { status: "unsupported" };
      if (typeof remainingMs !== "number" || !Number.isInteger(remainingMs) || remainingMs <= 0)
        return UNAVAILABLE;
      const origin = deps.origin(event);
      if (origin === null) return UNAVAILABLE;
      const duration = Math.min(remainingMs, NATIVE_CALENDAR_WINDOW_MS);
      const expiresAt = Date.now() + duration;
      const { id } = request as { id?: unknown };
      const controller = new AbortController();
      const signal = AbortSignal.any([AbortSignal.timeout(duration), controller.signal]);
      if (typeof id === "string") {
        if (pending.has(id)) return UNAVAILABLE;
        pending.set(id, { page: event, controller });
      }
      let prepared: MacAppPrepared | undefined;
      try {
        // Even looking up metadata can reveal whether a private item exists.
        if (
          !(await deps.verifyClaim(event, request, undefined, signal)) ||
          signal.aborted ||
          !deps.stillFromApp(event)
        )
          return UNAVAILABLE;
        // The server's own claim is no consent: macOS grants these apps to the desktop app as a
        // whole, whichever server it shows.
        if (!(await deps.consent.authorize(origin, kind))) return CANCELLED;
        if (signal.aborted || !deps.stillFromApp(event) || deps.origin(event) !== origin)
          return UNAVAILABLE;
        prepared = await deps.handlers[kind]!.prepare(operation, {
          signal,
          // Once started, let a prepared write finish and report its outcome.
          helper: (command, input) =>
            deps.helper(kind, command, input, prepared ? undefined : signal),
          confirmSend: async (recipient, text) => {
            const deadline = AbortSignal.timeout(SEND_CONFIRM_MS);
            const sent = await deps.confirmSend(origin, recipient, text, deadline);
            return sent && !deadline.aborted;
          },
        });
      } catch (error) {
        if (!signal.aborted) deps.report(error);
        return UNAVAILABLE;
      } finally {
        if (typeof id === "string") pending.delete(id);
      }
      if (!("perform" in prepared)) return prepared;
      if (signal.aborted || Date.now() >= expiresAt || !deps.stillFromApp(event))
        return UNAVAILABLE;
      const ticket = randomUUID();
      // A claim made just before preparation expires has its own server-verified start window.
      const startBy = expiresAt + NATIVE_DEVICE_START_WINDOW_MS;
      const startSignal = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(Math.max(1, startBy - Date.now())),
      ]);
      startSignal.addEventListener("abort", () => tickets.delete(ticket));
      tickets.set(ticket, {
        page: event,
        request,
        origin,
        kind,
        controller,
        signal: startSignal,
        perform: prepared.perform,
        expiresAt: startBy,
      });
      return { ticket };
    },

    async perform(event: IpcCaller, ticket: unknown): Promise<RakazoDesktopMacAppResponse> {
      if (typeof ticket !== "string" || pending.has(ticket)) return UNAVAILABLE;
      const entry = tickets.get(ticket);
      if (!entry) return UNAVAILABLE;
      tickets.delete(ticket);
      if (
        entry.page.sender !== event.sender ||
        entry.page.senderFrame !== event.senderFrame ||
        !deps.stillFromApp(entry.page) ||
        entry.expiresAt <= Date.now()
      )
        return UNAVAILABLE;
      pending.set(ticket, entry);
      try {
        if (!(await deps.verifyClaim(event, entry.request, ticket, entry.signal)))
          return UNAVAILABLE;
      } catch (error) {
        if (!entry.signal.aborted) deps.report(error);
        return UNAVAILABLE;
      } finally {
        pending.delete(ticket);
      }
      if (
        entry.signal.aborted ||
        Date.now() >= entry.expiresAt ||
        !deps.stillFromApp(entry.page) ||
        deps.origin(entry.page) !== entry.origin ||
        !deps.consent.allows(entry.origin, entry.kind)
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
