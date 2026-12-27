import { FetchError } from "@boatdev/sdk";
import { deferred } from "@rakazo/core/test-async";
import { vi } from "vitest";
import { FakeBoatApi } from "./boat-sandbox.test-support.js";

type Operation = "create" | "resume" | "recover" | "command" | "deleteSandbox";
type Phase = "before" | "after";
type Effect = () => void | Promise<void>;

/** One script entry per SDK attempt, consumed on arrival even if a later call finishes first. */
export class BoatSimulation extends FakeBoatApi {
  private readonly scripts = new Map<Operation, Partial<Record<Phase, Effect>>[]>();
  readonly events: { operation: Operation; phase: Phase; at: number }[] = [];

  /** Keep signed uploads and downloads inside this simulation during workspace restore. */
  routeTransfers() {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (init?.method !== "PUT") return this.serveDownload(String(url));
      this.completeUpload(String(url), new Uint8Array(init.body as Buffer));
      return new Response(null, { status: 204 });
    });
  }

  next(operation: Operation, effects: Partial<Record<Phase, Effect>>) {
    const queue = this.scripts.get(operation) ?? [];
    queue.push(effects);
    this.scripts.set(operation, queue);
  }

  hold(operation: Operation, phase: Phase) {
    const reached = deferred();
    const release = deferred();
    this.next(operation, {
      [phase]: () => {
        reached.resolve();
        return release.promise;
      },
    });
    return { reached: reached.promise, release: () => release.resolve() };
  }

  private scripted<Args extends unknown[], Result>(
    operation: Operation,
    execute: (...args: Args) => Promise<Result>,
  ) {
    return async (...args: Args) => {
      const effects = this.scripts.get(operation)?.shift();
      this.events.push({ operation, phase: "before", at: Date.now() });
      await effects?.before?.();
      const result = await execute(...args);
      this.events.push({ operation, phase: "after", at: Date.now() });
      await effects?.after?.();
      return result;
    };
  }

  override create = this.scripted("create", super.create.bind(this));
  override resume = this.scripted("resume", super.resume.bind(this));
  override recover = this.scripted("recover", super.recover.bind(this));
  override command = this.scripted("command", super.command.bind(this));
  override deleteSandbox = this.scripted("deleteSandbox", super.deleteSandbox.bind(this));
}

export function loseReply(): never {
  throw new FetchError(
    Object.assign(new Error("GOAWAY"), { code: "UND_ERR_INFO" }),
    "connection closed",
  );
}
