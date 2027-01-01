import { bestEffort } from "@rakazo/logging";
import type { ClientOperation, MonitoringConfig } from "@rakazo/logging/monitoring";
import {
  createClientErrorReporter,
  isMonitoringUserId,
  nativeMonitoringDsn,
  sanitizeMonitoringEvent,
} from "@rakazo/logging/monitoring";
import type * as ElectronSentry from "@sentry/electron/main";
import { dialog } from "electron";
import { configureNativeCrashReporting, disableNativeCrashReporting } from "./native-crashes.js";

const errors = createClientErrorReporter();
let sdk: typeof ElectronSentry | undefined;
let generation = 0;
let identifications = 0;
let selected = false;
let userId: string | undefined;
let activeDsn: string | undefined;
let activeEndpoint: string | undefined;
let sdkDsn: string | undefined;
let release: string | undefined;
let loading: Promise<typeof ElectronSentry> | undefined;
let nativeCrashReporting = false;
let fatalErrorReporting = false;
const deliveries = new Set<Promise<void>>();
/** Matches the SDK's own wait before it lets an uncaught exception continue. */
const FATAL_FLUSH_MS = 2_000;
let environment: string | undefined;
let activeTransport: ReturnType<typeof ElectronSentry.makeElectronTransport> | undefined;
let transportOptions: Parameters<typeof ElectronSentry.makeElectronTransport>[0] | undefined;
let configuring: Promise<void> = Promise.resolve();
let retryTimer: ReturnType<typeof setTimeout> | undefined;
const owners = new Map<string, ReturnType<typeof ElectronSentry.makeElectronTransport>>();

/** A local or agent build would otherwise file its errors as the production release's. */
export function desktopReportsErrors(
  packaged: boolean,
  release = process.env.RAKAZO_DESKTOP_RELEASE,
): boolean {
  return packaged && release === "1";
}

export function reportDesktopError(
  error: unknown,
  operation: ClientOperation,
  tags?: Record<string, string>,
): void {
  errors.capture(error, operation, tags);
}

export function installDesktopEarlyErrorReporting(): void {
  process.on("uncaughtExceptionMonitor", (error) => {
    reportDesktopError(error, "desktop.startup");
  });
  // A launcher that closed its end of stdout or stderr must not turn every log line into a crash.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reportDesktopError(error, "desktop.startup");
    });
  }
}

/** The SDK costs memory for the whole session, so it loads only once there is something to send. */
function loadSdk(): Promise<typeof ElectronSentry> {
  if (!loading) {
    const pending = import("@sentry/electron/main")
      .then((Sentry) => {
        if (!sdk) initSdk(Sentry);
        sdk = Sentry;
        return Sentry;
      })
      .catch((error: unknown) => {
        if (loading === pending) loading = undefined;
        throw error;
      });
    loading = pending;
  }
  return loading;
}

function deliver(
  current: number,
  error: unknown,
  operation: ClientOperation,
  tags?: Record<string, string>,
): void {
  const send = async () => {
    const Sentry = await loadSdk();
    if (current !== generation || activeEndpoint === undefined) return;
    activeTransport ??= Sentry.makeElectronTransport({ ...transportOptions!, url: activeEndpoint });
    Sentry.captureException(error, {
      tags: {
        ...tags,
        operation,
        surface: "desktop",
        "desktop.platform": process.platform,
        "desktop.arch": process.arch,
        "monitoring.connection": current,
      },
    });
  };
  // Reporting must never fail a product operation, nor keep a fatal error's dialog from showing.
  const delivery = bestEffort("desktop.monitoring.report", send()).then(() => undefined);
  deliveries.add(delivery);
  void delivery.finally(() => deliveries.delete(delivery));
}

/**
 * Listening for uncaught exceptions turns off Electron's own error dialog, so this shows it once
 * the report is sent, as the SDK's handler did, instead of blocking the report behind the dialog.
 */
function installFatalErrorReporting(): void {
  if (fatalErrorReporting) return;
  fatalErrorReporting = true;
  process.on("uncaughtException", (error) => {
    void (async () => {
      await Promise.all(deliveries);
      if (sdk) await bestEffort("desktop.monitoring.flush", sdk.flush(FATAL_FLUSH_MS));
      // Electron always adds one listener of its own; the dialog shows only when no one else listens.
      if (process.listenerCount("uncaughtException") > 2) return;
      console.error("Uncaught Exception:");
      console.error(error);
      dialog.showErrorBox(
        "A JavaScript error occurred in the main process",
        `Uncaught Exception:\n${error.stack ?? `${error.name}: ${error.message}`}`,
      );
    })();
  });
}

function initSdk(Sentry: typeof ElectronSentry): void {
  Sentry.init({
    dsn: sdkDsn,
    release,
    ipcMode: Sentry.IPCMode.Classic,
    getSessions: () => [],
    defaultIntegrations: false,
    integrations: [
      Sentry.eventFiltersIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
    ],
    transport: (initialOptions) => {
      transportOptions = initialOptions;
      return {
        send: (envelope) => {
          const id = typeof envelope[0].event_id === "string" ? envelope[0].event_id : undefined;
          const transport = id ? owners.get(id) : undefined;
          if (id) owners.delete(id);
          return transport?.send(envelope) ?? Promise.resolve({ statusCode: 200 });
        },
        flush: (timeout) => activeTransport?.flush(timeout) ?? Promise.resolve(true),
      };
    },
    enableOpenTelemetrySetup: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      stackFrameVariables: false,
    },
    beforeSend: (event, hint) => {
      if (!activeTransport) return null;
      const owner = event.tags?.["monitoring.connection"];
      if (owner !== generation) return null;
      hint.attachments = [];
      event.environment = environment;
      if (event.event_id) {
        if (owners.size >= 100) owners.delete(owners.keys().next().value!);
        owners.set(event.event_id, activeTransport);
      }
      const sanitized = sanitizeMonitoringEvent(
        event,
        event.tags?.["native.crash"] === "true" ? undefined : userId,
      );
      delete sanitized.contexts;
      return sanitized;
    },
  });
}

export function disableDesktopMonitoring(): void {
  generation++;
  identifications++;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  activeTransport = undefined;
  activeEndpoint = undefined;
  activeDsn = undefined;
  userId = undefined;
  owners.clear();
  sdk?.setUser(null);
  errors.install(undefined);
  if (nativeCrashReporting) disableNativeCrashReporting();
}

/** SDK observers initialize once; only the connection's transport and attribution change. */
export function configureDesktopMonitoring(
  fetchConfig: () => Promise<Response>,
  options: { version: string; base: string; reportsErrors: boolean },
): Promise<void> {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  const current = ++generation;
  identifications++;
  if (selected) errors.reset();
  selected = true;
  if (nativeCrashReporting) disableNativeCrashReporting();
  activeTransport = undefined;
  activeEndpoint = undefined;
  activeDsn = undefined;
  owners.clear();
  userId = undefined;
  sdk?.setUser(null);
  let retryAttempt = 0;
  const retry = () => {
    if (current !== generation) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(
      () => {
        retryTimer = undefined;
        configuring = configuring.then(attempt).catch(() => undefined);
      },
      Math.min(1_000 * 2 ** Math.min(retryAttempt++, 5), 30_000),
    );
    retryTimer.unref?.();
  };
  const attempt = async () => {
    if (current !== generation) return;
    const identification = identifications;
    let config: MonitoringConfig;
    try {
      const response = await fetchConfig();
      if (!response.ok) {
        retry();
        return;
      }
      config = (await response.json()) as MonitoringConfig;
    } catch {
      retry();
      return;
    }
    if (current !== generation) return;
    if (!config.dsn || !options.reportsErrors) {
      errors.install(undefined);
      return;
    }
    try {
      sdkDsn = nativeMonitoringDsn(options.base, config.dsn, "desktop");
      release = `rakazo-desktop@${options.version}`;
      const url = new URL(sdkDsn);
      const project = url.pathname.split("/").pop()!;
      const prefix = url.pathname.slice(0, url.pathname.lastIndexOf("/"));
      activeEndpoint = `${url.origin}${prefix}/api/${project}/envelope/?sentry_key=${url.username}`;
    } catch {
      /* Keep the bounded queue until the connection can be configured again. */
      return;
    }
    activeTransport = undefined;
    activeDsn = config.dsn;
    environment = config.environment ?? undefined;
    userId =
      identification === identifications && isMonitoringUserId(config.userId)
        ? config.userId
        : undefined;
    nativeCrashReporting = true;
    configureNativeCrashReporting(options.base, (error, operation, tags) => {
      if (current === generation) reportDesktopError(error, operation, tags);
    });
    installFatalErrorReporting();
    errors.install({
      capture: (error, operation, tags) => {
        if (current === generation) deliver(current, error, operation, tags);
      },
    });
  };
  configuring = configuring.then(attempt).catch(() => undefined);
  return configuring;
}

export async function refreshDesktopMonitoringUser(
  fetchConfig: () => Promise<Response>,
): Promise<void> {
  userId = undefined;
  sdk?.setUser(null);
  const current = generation;
  const identification = ++identifications;
  try {
    const response = await fetchConfig();
    if (!response.ok) return;
    const config = (await response.json()) as MonitoringConfig;
    if (current === generation && identification === identifications && config.dsn === activeDsn)
      userId = isMonitoringUserId(config.userId) ? config.userId : undefined;
  } catch {
    /* Reports remain anonymous. */
  }
}
