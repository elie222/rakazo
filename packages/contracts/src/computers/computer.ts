import * as z from "zod";
import { Id, IsoDate, SandboxKind } from "../ids.js";
import type { ProviderSettingsField } from "../models/provider-settings.js";
import { ProviderSettingsFieldSchema } from "../models/provider-settings.js";

export const ComputerModeSchema = z.enum(["team", "dedicated"]);
export type ComputerMode = z.infer<typeof ComputerModeSchema>;

/** How big a machine a cloud computer runs on. Providers without sizes ignore it. */
export const ComputerSizeSchema = z.enum(["standard", "large", "xlarge"]);
export type ComputerSize = z.infer<typeof ComputerSizeSchema>;

/**
 * Every state a stored computer row can be in. `suspending` is a claim while it stops or is
 * replaced, and `quarantined` holds a machine whose stop was never confirmed until it is replaced.
 */
const ComputerStateSchema = z.enum([
  "stopped",
  "booting",
  "running",
  "suspending",
  "suspended",
  "quarantined",
  "error",
]);
export type ComputerState = z.infer<typeof ComputerStateSchema>;

export const COMPUTER_UPDATE_STAGES = [
  "preparing",
  "saving",
  "recreating",
  "restoring",
  "reconnecting",
] as const;
export const ComputerUpdateSchema = z.object({
  canReleaseReservation: z.boolean().optional(),
  action: z.enum(["update", "recover"]),
  id: Id,
  botId: Id,
  name: z.string(),
  mode: ComputerModeSchema,
  status: z.enum(["queued", "running", "interrupted", "completed", "failed"]),
  stage: z.enum(COMPUTER_UPDATE_STAGES),
});
export type ComputerUpdate = z.infer<typeof ComputerUpdateSchema>;

/** The error code of a restore refused because the computer is running. */
export const COMPUTER_RUNNING_ERROR = "COMPUTER_RUNNING";

/** The error code of an action refused because another run holds the computer. */
export const COMPUTER_BUSY_ERROR = "COMPUTER_BUSY";

/** An earlier saved copy of a computer's home that its owner can restore. */
export const ComputerHomeVersionSchema = z.object({ id: Id, savedAt: IsoDate });
export type ComputerHomeVersion = z.infer<typeof ComputerHomeVersionSchema>;

export const ComputerStatusSchema = z.object({
  botId: Id,
  computerId: Id.optional(),
  mode: ComputerModeSchema,
  kind: SandboxKind,
  state: ComputerStateSchema.extract(["stopped", "booting", "running", "suspended", "error"]),
  controlHolder: z.enum(["bot", "user", "none"]),
  controlBotId: Id.nullable(),
  takeoverRequested: z.boolean(),
  screenAvailable: z.boolean(),
  screenWidth: z.number().int().positive(),
  screenHeight: z.number().int().positive(),
  homeRevision: z.string().nullable(),
  busyBotName: z.string().nullable(),
  canUpdate: z.boolean(),
  terminalAvailable: z.boolean(),
  /** True when the computer is the person's own machine, which has no remote screen to show. */
  runsOnUserMachine: z.boolean().optional(),
  /** Set only while the user should see that the disk is nearly full. */
  diskFullPercent: z.number().int().min(0).max(100).optional(),
  /** True when other people share the Space, and with it this computer and its browser sign-ins. */
  shared: z.boolean().optional(),
  /** True when another person in the Space has control, so this viewer only watches. */
  controlledByOther: z.boolean().optional(),
  /** This computer has work or a screen lease which would prevent repair. */
  repairBlocked: z.boolean().optional(),
  /** The viewer's own control lease, set only for the person holding it; closing hands it back. */
  controlLeaseId: Id.optional(),
});
export type ComputerStatus = z.infer<typeof ComputerStatusSchema>;
export function computerRepairAction(
  status: Pick<ComputerStatus, "canUpdate">,
): "recover" | "reset" {
  return status.canUpdate ? "recover" : "reset";
}

/** Older servers send only the viewer and bot activity fields. */
export function computerRepairBlocked(
  status: Pick<ComputerStatus, "repairBlocked" | "busyBotName" | "controlledByOther">,
): boolean {
  return Boolean(status.repairBlocked || status.busyBotName || status.controlledByOther);
}

export const COMPUTER_CONTROL_ALREADY_HELD = "COMPUTER_CONTROL_ALREADY_HELD";

/** A computer screen to load, and how its URL signs the viewer in. */
export const ComputerScreenSchema = z.object({
  url: z.string().nullable(),
  /** A top-level web viewer for a read-only screen that requires its own origin. */
  externalUrl: z.string().optional(),
  /**
   * Set when the URL signs in with a code that works once and ends the session an earlier code
   * opened, so loading it a second time, or loading a newer one beside it, loses the screen.
   * `screen` names what the URL shows apart from that code: URLs with the same value show the
   * same screen. Absent when the URL can be loaded again, and from older servers.
   */
  singleUseSignIn: z.object({ screen: z.string() }).optional(),
});

export const ComputerReleaseReasonSchema = z.enum(["done", "skipped"]);
export type ComputerReleaseReason = z.infer<typeof ComputerReleaseReasonSchema>;

export const ComputerProviderFieldSchema = ProviderSettingsFieldSchema;
export type ComputerProviderField = ProviderSettingsField;
export const ComputerProviderDescriptorSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  fields: z.array(ComputerProviderFieldSchema),
  /** `signIn`: an account connects it by signing in to the provider instead of entering keys. */
  capabilities: z.object({ perAccount: z.boolean(), signIn: z.boolean() }),
});
export type ComputerProviderDescriptor = z.infer<typeof ComputerProviderDescriptorSchema>;
export const ComputerProviderSettingsSchema = z.object({
  provider: z.string(),
  defaultProvider: z.string(),
  providers: z.array(ComputerProviderDescriptorSchema),
  values: z.record(z.string(), z.string()),
  savedSecrets: z.record(z.string(), z.boolean()),
  /** How the saved connection was made by signing in; `expired` once the provider ended it. */
  signedIn: z.enum(["active", "expired"]).nullable(),
});
export type ComputerProviderSettings = z.infer<typeof ComputerProviderSettingsSchema>;
export const ComputerProviderUpdateSchema = z.object({
  provider: z.string().trim().min(1).max(64),
  values: z.record(z.string().max(64), z.string().trim().max(4096)).default({}),
});
export type ComputerProviderUpdate = z.infer<typeof ComputerProviderUpdateSchema>;

/** Messages authored by the server before it accepts a computer connection. */
export const computerProviderProblems = {
  unknownProvider: "Unknown computer provider",
  verificationFailed: "Could not verify computer settings",
  accountSettingsUnavailable: "This deployment cannot use account computer settings",
} as const;

/** The web page a computer provider sends a sign-in back to: its registered redirect URI. */
export const COMPUTER_SIGN_IN_CALLBACK_PATH = "/computers/sign-in/callback";
export const ComputerSignInCompleteSchema = z.object({
  state: z.string().min(1).max(1024),
  code: z.string().min(1).max(4096),
});

/** The vCPUs and memory each computer size provides. */
export const COMPUTER_SIZE_SPECS: Record<ComputerSize, { vcpus: number; memoryGb: number }> = {
  standard: { vcpus: 4, memoryGb: 8 },
  large: { vcpus: 8, memoryGb: 16 },
  xlarge: { vcpus: 16, memoryGb: 32 },
};
