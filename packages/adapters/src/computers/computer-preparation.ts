type Pending = { controller: AbortController; done: Promise<void> };

/** Share setup for one machine until it succeeds or the provider invalidates it. */
export class ComputerPreparation {
  private readonly machines = new Map<string, Pending | "ready">();

  constructor(private readonly label: string) {}

  isReady(id: string) {
    return this.machines.get(id) === "ready";
  }

  async prepare(id: string, setup: (signal: AbortSignal) => Promise<void>): Promise<void> {
    const current = this.machines.get(id);
    if (current === "ready") return;
    if (current) return current.done;

    const controller = new AbortController();
    // Register before invoking provider code, which may synchronously invalidate setup.
    const done = Promise.resolve()
      .then(() => {
        if (!controller.signal.aborted) return setup(controller.signal);
      })
      .then(() => {
        // Teardown can race a provider call that ignores cancellation. It may even have
        // started another setup under the same id before the first one returns.
        if (this.machines.get(id) !== pending) {
          throw new Error(`${this.label} preparation was invalidated during teardown`);
        }
        this.machines.set(id, "ready");
      })
      .finally(() => {
        if (this.machines.get(id) === pending) this.machines.delete(id);
      });
    const pending = { controller, done };
    this.machines.set(id, pending);
    return done;
  }

  /** Pausing can preserve completed setup while an unfinished setup could wake the machine. */
  cancelPending(id: string) {
    const current = this.machines.get(id);
    if (current && current !== "ready") this.forget(id);
  }

  forget(id: string) {
    const current = this.machines.get(id);
    this.machines.delete(id);
    if (current && current !== "ready") current.controller.abort();
  }
}
