import type { AdapterContext, ComputerRef, PageBrowserCommand } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { z } from "zod";
import {
  COMPUTER_SCREEN_UNAVAILABLE,
  PAGE_BROWSER_INTERRUPTED,
  PAGE_BROWSER_TIMED_OUT,
} from "./computer-screens.js";

type Failed = {
  error?: unknown;
  dialog?: unknown;
  fallback?: unknown;
  uncertain?: unknown;
  runner?: unknown;
  browserHealth?: unknown;
};

const browserHealth = z
  .object({
    memoryAvailableBytes: z.number().int().nonnegative(),
    memoryTotalBytes: z.number().int().positive(),
    tabCount: z.number().int().nonnegative().optional(),
  })
  .refine(({ memoryAvailableBytes, memoryTotalBytes }) => memoryAvailableBytes <= memoryTotalBytes);

function healthFields(computer: ComputerRef, value: unknown) {
  if (value === undefined) return undefined;
  const { data } = browserHealth.safeParse(value);
  if (!data) return undefined;
  return {
    "sandbox.provider_ref": computer.providerRef,
    "browser.tabs": data.tabCount,
    "computer.memory.available_bytes": data.memoryAvailableBytes,
    "computer.memory.total_bytes": data.memoryTotalBytes,
  };
}

const browserCrash = z.object({
  status: z
    .enum([
      "crashed",
      "killed",
      "abnormal",
      "oom",
      "oom killed",
      "evicted for memory",
      "failed to launch",
      "unknown",
    ])
    .catch("unknown"),
  errorCode: z.int32(),
  version: z
    .string()
    .regex(/^\d{1,4}(?:\.\d{1,6}){3}$/)
    .optional()
    .catch(undefined),
});

export function logBrowserCrash(
  computer: ComputerRef,
  request: PageBrowserCommand,
  context: AdapterContext,
  result: { browserCrash?: unknown; browserHealth?: unknown },
) {
  const { data } = browserCrash.safeParse(result.browserCrash);
  if (!data) return;
  getLogger().warn("computer.browser_crashed", {
    ...browserFields(computer, request, context),
    ...healthFields(computer, result.browserHealth),
    "browser.crash.status": data.status,
    "browser.crash.error_code": data.errorCode,
    "browser.version": data.version,
  });
}

const HEALTH_WINDOW_MS = 60_000;
let healthWindow = -1;
const sampledBrowsers = new Set<string>();

export function logPageBrowserHealth(
  computer: ComputerRef,
  request: PageBrowserCommand,
  context: AdapterContext,
  value: unknown,
) {
  const fields = healthFields(computer, value);
  if (!fields) return;
  const window = Math.floor(Date.now() / HEALTH_WINDOW_MS);
  if (window !== healthWindow) {
    sampledBrowsers.clear();
    healthWindow = window;
  }
  const key = JSON.stringify([
    computer.kind,
    computer.providerRef,
    context.botId ?? computer.botId,
  ]);
  if (sampledBrowsers.has(key)) return;
  sampledBrowsers.add(key);
  getLogger().info("computer.page_browser_health", {
    ...browserFields(computer, request, context),
    ...fields,
  });
}

/**
 * Prefixes of failures the desktop, supervisor and page browser write themselves, never the page.
 * The supervisor and page browser run in the computer, so theirs are copies of their text.
 */
const KNOWN_FAILURES: [prefix: string, kind: string][] = [
  [PAGE_BROWSER_TIMED_OUT, "timeout"],
  [PAGE_BROWSER_INTERRUPTED, "interrupted"],
  [COMPUTER_SCREEN_UNAVAILABLE, "screen_busy"],
  ["This Team Computer cannot allocate another screen", "screen_busy"],
  // The page browser closes an alert itself, so its result names no open dialog.
  ["The page showed an alert", "dialog"],
  ["The page opened tabs that were closed, and this tab could not be read again", "reread_failed"],
  ["browser_run timed out after ", "script_timeout"],
  ["Playwright runner is unavailable:", "runner_unavailable"],
  ["This page looks like a checkout or payment page.", "purchase_blocked"],
];

function browserRunErrorKind(error: string): string | undefined {
  if (/AttributeError:\s+page\.\w+\s+is not exposed in browser_run/.test(error)) {
    return "disallowed_api";
  }
  if (/playwright\._impl\._errors\.TimeoutError|\bTimeoutError:/.test(error)) {
    return "playwright_timeout";
  }
  if (/\b(?:SyntaxError|IndentationError|TabError):/.test(error)) return "syntax_error";
  if (/\b(?:ModuleNotFoundError|ImportError):/.test(error)) return "missing_module";
  if (/playwright\._impl\._errors\.Error:/.test(error)) return "playwright_error";
  return undefined;
}

/**
 * Why a page browser call failed, as one of a few kinds. The error's own words can quote the
 * page, so only the kind is logged.
 */
export function pageBrowserFailureKind(result: Failed, command?: PageBrowserCommand["command"]) {
  const error = typeof result.error === "string" ? result.error : "";
  if (typeof result.dialog === "string") return "dialog";
  if (/^All (\d+ )?Team Computer screens are in use/.test(error)) return "screen_busy";
  const known = KNOWN_FAILURES.find(([prefix]) => error.startsWith(prefix));
  if (known) return known[1];
  // The page browser hit an error it could not settle, such as losing the browser's debug connection.
  if (result.fallback === "computer_act") return "page_error";
  if (command === "run") {
    const runKind = browserRunErrorKind(error);
    if (runKind) return runKind;
    if (result.uncertain === true) return "script_error";
  }
  // A step stopped where its effect is unknown, such as a card field that may not have cleared.
  if (result.uncertain === true) return "uncertain";
  // Settled: nothing on the page changed, such as a missing element.
  return "refused";
}

export function logPageBrowserFailure(
  computer: ComputerRef,
  request: PageBrowserCommand,
  context: AdapterContext,
  result: Failed,
) {
  const runner =
    request.command === "run" && (result.runner === "preinstalled" || result.runner === "uv")
      ? { "browser.run.runner": result.runner }
      : undefined;
  getLogger().info("computer.page_browser_failed", {
    ...browserFields(computer, request, context),
    "browser.failure": pageBrowserFailureKind(result, request.command),
    ...runner,
    ...healthFields(computer, result.browserHealth),
  });
}

function browserFields(
  computer: ComputerRef,
  request: PageBrowserCommand,
  context: AdapterContext,
) {
  return {
    "sandbox.id": computer.id,
    provider: computer.kind,
    ...(context.runId ? { "run.id": context.runId } : {}),
    ...(context.botId ? { "bot.id": context.botId } : {}),
    "browser.command": request.command,
  };
}
