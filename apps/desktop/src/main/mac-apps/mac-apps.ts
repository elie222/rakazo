import { randomUUID } from "node:crypto";
import type {
  RakazoDesktopMacAppFailure,
  RakazoDesktopMacAppRequest,
  RakazoDesktopMacAppResponse,
} from "@rakazo/contracts";
import { NATIVE_CALENDAR_WINDOW_MS, NATIVE_DEVICE_START_WINDOW_MS } from "@rakazo/contracts";
import type { WebContents } from "electron";
import { t } from "../i18n.js";
import type { IpcCaller } from "../ipc/ipc.js";
import type { MacHelperAnswer } from "./mac-helper.js";

/** An outside label must not add lines or reorder the native confirmation. */
export const oneLine = (text: unknown) =>
  typeof text === "string" ? text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim() : "";

/** A field cannot introduce a new approval row. Keep joiners for emoji and script shaping. */
export function previewField(value = "") {
  return value.replace(/\r\n|[\\↵\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => {
    if (char === "\u200c" || char === "\u200d") return char;
    if (/[\r\n\p{Zl}\p{Zp}]/u.test(char)) return " ↵ ";
    return `\\u{${char.codePointAt(0)!.toString(16)}}`;
  });
}

type MacAppPrompt = { title: string; detail: string; action: string };

/** What a handler may use. Both reach only the app and window the request came for. */
export interface MacAppContext {
  signal?: AbortSignal;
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
  typeof value === "string" ? value.slice(0, LABEL_MAX).replace(/[\uD800-\uDBFF]$/, "") : value;

/** How a confirmation names a calendar or list: its name, then its account on the next line. */
export const accountLabel = ({ name, accountName }: { name: string; accountName: string }) =>
  [oneLine(name), oneLine(accountName)].filter(Boolean).join("\n");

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
  confirm: (
    sender: WebContents,
    prompt: MacAppPrompt,
    signal: AbortSignal,
  ) => Promise<boolean | undefined>;
  /** Asked again after the confirmation, since the window can move to another server meanwhile. */
  stillFromApp: (event: IpcCaller) => boolean;
  report: (error: unknown) => void;
}) {
  const pending = new Map<string, { page: IpcCaller; controller: AbortController }>();
  const tickets = new Map<
    string,
    {
      page: IpcCaller;
      request: unknown;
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
      let unavailable = false;
      try {
        // Even looking up a title for consent can reveal whether a private item exists.
        if (
          !(await deps.verifyClaim(event, request, undefined, signal)) ||
          signal.aborted ||
          !deps.stillFromApp(event)
        )
          return UNAVAILABLE;
        prepared = await deps.handlers[kind]!.prepare(operation, {
          signal,
          // Once started, let a confirmed write finish and report its outcome.
          helper: (command, input) =>
            deps.helper(kind, command, input, prepared ? undefined : signal),
          confirm: async (prompt) => {
            const pages = reviewPages(prompt.detail);
            if (!pages.length) {
              unavailable = true;
              return false;
            }
            for (const [index, detail] of pages.entries()) {
              const answer =
                !signal.aborted && Date.now() < expiresAt && deps.stillFromApp(event)
                  ? await deps.confirm(
                      event.sender,
                      {
                        title:
                          pages.length === 1
                            ? prompt.title
                            : `${prompt.title} (${index + 1}/${pages.length})`,
                        detail,
                        action: index === pages.length - 1 ? prompt.action : t("Continue"),
                      },
                      signal,
                    )
                  : undefined;
              if (signal.aborted || answer === undefined) {
                unavailable = true;
                return false;
              }
              if (!answer) return false;
            }
            return true;
          },
        });
        if (unavailable) return UNAVAILABLE;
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
      if (entry.signal.aborted || Date.now() >= entry.expiresAt || !deps.stillFromApp(entry.page))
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

// Native alerts do not scroll. Keep every line reviewable before offering the final action.
export function reviewPages(detail: string) {
  const lineCount = (value: string) => value.split(/\r\n|[\r\n\u2028\u2029]/).length;
  if (detail.length <= 500 && lineCount(detail) <= 10) return [detail];
  const pages = [];
  let page = "";
  let lines = 1;
  let space = -1;
  for (const { segment } of new Intl.Segmenter().segment(detail)) {
    if (segment.length > 500) return [];
    const breaks = lineCount(segment) - 1;
    const full = lines + breaks > 10;
    if (page && (page.length + segment.length > 500 || full)) {
      const end =
        !full && space >= 350 && page.length - space - 1 + segment.length <= 500
          ? space + 1
          : page.length;
      pages.push(page.slice(0, end));
      page = page.slice(end);
      lines = lineCount(page);
      space = -1;
    }
    if (segment === " ") space = page.length;
    page += segment;
    lines += breaks;
  }
  pages.push(page);
  return pages;
}
