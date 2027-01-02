import { constants } from "node:os";

/**
 * Stops the worker and saves and stops its running computers too. The desktop stack sends this
 * instead of SIGTERM when quitting, so a worker stopped only to restart its services keeps them.
 */
export const STOP_WITH_COMPUTERS_SIGNAL = "SIGUSR2";

const SHUTDOWN_SIGNALS = ["SIGTERM", "SIGINT"] as const;

const exitDuringStartup = (signal: (typeof SHUTDOWN_SIGNALS)[number]) =>
  process.exit(128 + constants.signals[signal]);

/**
 * Exits at once on SIGTERM or SIGINT until `stopOnShutdownSignals` takes over. Without a listener
 * the kernel drops these signals when Node is a container's first process, so a stop during
 * start-up would be lost. Postgres rolls back open work and frees locks when the connection closes.
 */
export function exitOnShutdownSignalsDuringStartup(): void {
  for (const signal of SHUTDOWN_SIGNALS) process.on(signal, exitDuringStartup);
}

/**
 * Calls `stop` on SIGTERM or SIGINT; `stop` must tolerate repeat calls. The listeners stay
 * registered because libraries such as Composio's telemetry re-raise the signal after their own
 * cleanup: with no listener left, Node would die before `stop` hands back in-flight runs and
 * releases their computer leases.
 */
export function stopOnShutdownSignals(stop: () => unknown): void {
  for (const signal of SHUTDOWN_SIGNALS) {
    process.on(signal, () => void stop());
    process.off(signal, exitDuringStartup);
  }
}
