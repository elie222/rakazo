/**
 * The API and the worker in one process, for a small self-hosted machine: they load the same
 * packages, so together they take less memory. A crash or a busy job then affects both.
 */
import { shareProcess } from "@rakazo/core/node/process-parts";

shareProcess(["api", "worker"]);
await import("./index.js");
await import("@rakazo/worker");
