import type { BackgroundJob, BackgroundJobPayloads } from "../background-jobs.js";
import { MACHINE_CLEANUP_MAX_ATTEMPTS } from "../background-jobs.js";
import type { DevSandboxTemplateTarget } from "../computers.js";

export function devSandboxCleanupJobKey(sandboxId: string): string {
  return `dev-sandbox.cleanup:${sandboxId}`;
}

export function devSandboxCleanupJob(sandboxId: string, availableAt: Date): BackgroundJob {
  return {
    name: "dev-sandbox.cleanup",
    payload: { sandboxId },
    availableAt,
    replaceKey: devSandboxCleanupJobKey(sandboxId),
    maxAttempts: MACHINE_CLEANUP_MAX_ATTEMPTS,
  };
}

function devSandboxMachineDeleteJobKey(kind: string, providerRef: string): string {
  return `dev-sandbox.machine-delete:${JSON.stringify([kind, providerRef])}`;
}

export function devSandboxMachineDeleteJob(
  payload: BackgroundJobPayloads["dev-sandbox.machine-delete"],
  availableAt = new Date(),
): BackgroundJob {
  return {
    name: "dev-sandbox.machine-delete",
    payload,
    availableAt,
    replaceKey: devSandboxMachineDeleteJobKey(payload.kind, payload.providerRef),
    maxAttempts: MACHINE_CLEANUP_MAX_ATTEMPTS,
  };
}

export function devSandboxTemplateDeleteJobKey(kind: string, templateRef: string): string {
  return `dev-sandbox.template-delete:${JSON.stringify([kind, templateRef])}`;
}

export function devSandboxTemplateDeleteJob(
  payload: DevSandboxTemplateTarget,
  availableAt = new Date(),
): BackgroundJob {
  return {
    name: "dev-sandbox.template-delete",
    payload,
    availableAt,
    replaceKey: devSandboxTemplateDeleteJobKey(payload.kind, payload.templateRef),
    maxAttempts: MACHINE_CLEANUP_MAX_ATTEMPTS,
  };
}
