/**
 * Stops the worker and saves and stops its running computers too. The desktop stack sends this
 * instead of SIGTERM when quitting, so a worker stopped only to restart its services keeps them.
 */
export const STOP_WITH_COMPUTERS_SIGNAL = "SIGUSR2";

/**
 * Calls `stop` on SIGTERM or SIGINT; `stop` must tolerate repeat calls. The listeners stay
 * registered because libraries such as Composio's telemetry re-raise the signal after their own
 * cleanup: with no listener left, Node would die before `stop` hands back in-flight runs and
 * releases their computer leases.
 */
export function stopOnShutdownSignals(stop: () => unknown): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => void stop());
  }
}
