import * as z from "zod";
import { Id, IsoDate, SandboxKind } from "../ids.js";
import type { ProviderSettingsField } from "../models/provider-settings.js";
import { ProviderSettingsFieldSchema } from "../models/provider-settings.js";
import type { SettingsScope } from "../settings-scope.js";

/** Null uses the computer image's browser. Only explicit choices download an extra browser. */
export const ComputerBrowserSchema = z.enum(["camouwolf"]);
export type ComputerBrowser = z.infer<typeof ComputerBrowserSchema>;

export const ComputerModeSchema = z.enum(["team", "dedicated"]);
export type ComputerMode = z.infer<typeof ComputerModeSchema>;

/** How big a machine a cloud computer runs on. Providers without sizes ignore it. */
export const ComputerSizeSchema = z.enum(["standard", "large", "xlarge"]);
export type ComputerSize = z.infer<typeof ComputerSizeSchema>;

/** How big a machine an ephemeral dev sandbox runs on. Defaults to `small`. */
export const DevSandboxSizeSchema = z.enum(["small", ...ComputerSizeSchema.options]);
export type DevSandboxSize = z.infer<typeof DevSandboxSizeSchema>;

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

export const AWAKE_HOURS = [0, 1, 4, 8, 24] as const;
export type AwakeHours = (typeof AWAKE_HOURS)[number];

export const BackupGroupSchema = z.object({
  kind: z.enum(["archives", "git", "browser", "other"]),
  files: z.number().int().positive(),
  bytes: z.number().int().nonnegative(),
});
export type BackupGroup = z.infer<typeof BackupGroupSchema>;

export const ComputerBackupSchema = z.object({
  verifiedAt: IsoDate,
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  largestFileBytes: z.number().int().nonnegative(),
});

export const ComputerHomeInventorySchema = ComputerBackupSchema.extend({ revision: Id });
export type ComputerBackup = z.infer<typeof ComputerBackupSchema>;

export const ComputerStatusSchema = z.object({
  /** Omitted when a timed hold isn't available. Null means automatic sleep. */
  awakeUntil: IsoDate.nullable().optional(),
  /** Where a credit-charged computer stops unless more credit is held; set while it runs. */
  endsAt: IsoDate.optional(),
  /** How long the credits allow a stopped computer; only when that is under an hour. */
  availableSeconds: z.number().int().nonnegative().optional(),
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
  backup: ComputerBackupSchema.optional(),
  backupUnreadable: z.literal(true).optional(),
  backupLimit: z
    .object({
      unit: z.enum(["bytes", "files"]),
      maximum: z.number().int().nonnegative().optional(),
      selected: z.number().int().nonnegative().optional(),
      groups: z.array(BackupGroupSchema).max(4).optional(),
      lastSavedAt: IsoDate.optional(),
    })
    .optional(),
  /** True when other people share the Space, and with it this computer and its browser sign-ins. */
  shared: z.boolean().optional(),
  /** True when another person in the Space has control, so this viewer only watches. */
  controlledByOther: z.boolean().optional(),
  /** This computer has work or a screen lease which would prevent repair. */
  repairBlocked: z.boolean().optional(),
  /** Set only when force restart is not offered for this computer; absent when it is. */
  forceRestartUnavailable: z.boolean().optional(),
  /** Whether the viewer may erase it. */
  canErase: z.boolean().optional(),
  /** Whether the viewer may take control of its screen, open its terminal or reset it. */
  canControl: z.boolean().optional(),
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

const safeComputerProviderProblems = new Set<string>(Object.values(computerProviderProblems));

export function safeComputerProviderProblem(message: string): string {
  return safeComputerProviderProblems.has(message)
    ? message
    : "Could not save the computer provider.";
}
/** The web page a computer provider sends a sign-in back to: its registered redirect URI. */
export const COMPUTER_SIGN_IN_CALLBACK_PATH = "/computers/sign-in/callback";
export const ComputerSignInCompleteSchema = z.object({
  state: z.string().min(1).max(1024),
  code: z.string().min(1).max(4096),
});

/**
 * The size bots' computers start at: the account's for all of them, or the bound Space's for
 * its own. `available` is what the plan allows; larger sizes still show so an owner can see where
 * an upgrade leads.
 */
export const ComputerSizeSettingSchema = z.object({
  /** The size chosen; null until the account chooses one, or while a Space follows its members. */
  savedSize: ComputerSizeSchema.nullable(),
  /**
   * The size shown, within the plan. A Space following its members shows a size one of its
   * computers kept for itself, else null.
   */
  size: ComputerSizeSchema.nullable(),
  available: z.array(ComputerSizeSchema),
  canManage: z.boolean(),
});
export type ComputerSizeSetting = z.infer<typeof ComputerSizeSettingSchema>;

/** Memory and CPUs an account chose for its bots' VMs on this machine; null is its default. */
export const LocalComputerSizeSchema = z.object({
  memoryGb: z.number().int().positive().nullable(),
  cpus: z.number().int().positive().nullable(),
});
export type LocalComputerSize = z.infer<typeof LocalComputerSizeSchema>;

/** What this machine offers, and what applies while nothing is chosen, when that is known. */
const LocalComputerSizeOptionsSchema = z.object({
  memoryGb: z.array(z.number().int().positive()),
  cpus: z.array(z.number().int().positive()),
  defaults: z.object({
    memoryGb: z.number().positive().nullable(),
    cpus: z.number().int().positive().nullable(),
  }),
});
export type LocalComputerSizeOptions = z.infer<typeof LocalComputerSizeOptionsSchema>;

export const LocalComputerSizeSettingSchema = z.object({
  saved: LocalComputerSizeSchema,
  options: LocalComputerSizeOptionsSchema,
});
export type LocalComputerSizeSetting = z.infer<typeof LocalComputerSizeSettingSchema>;

/** Record a confirmed size without overriding the read's plan limits. */
export function applySavedComputerSize(
  setting: ComputerSizeSetting | null | undefined,
  size: ComputerSize | null,
): ComputerSizeSetting | undefined {
  if (!setting) return;
  const shown = size === null || setting.available.includes(size) ? size : setting.size;
  return { ...setting, savedSize: size, size: shown };
}

/**
 * What picking `size` for a cloud computer does: an upgrade prompt when the plan excludes it,
 * nothing when it is already the saved size, otherwise a save. A plan that shrank shows the size
 * it allows, so picking that saves it in place of the larger saved size.
 */
export function computerSizeChoice(
  size: ComputerSize,
  computer: { savedSize: ComputerSize | null },
  available: readonly ComputerSize[],
): "upgrade" | "unchanged" | "save" {
  if (!available.includes(size)) return "upgrade";
  return size === computer.savedSize ? "unchanged" : "save";
}

/** The menu value of a Space's "Same as yours" size, which follows its members' own. */
export const SAME_AS_ACCOUNT_SIZE = "account";

/** The menu values a size setting offers: a Space can also follow its members. */
export function computerSizeOptions(
  scope: SettingsScope,
): Array<ComputerSize | typeof SAME_AS_ACCOUNT_SIZE> {
  return scope === "space"
    ? [SAME_AS_ACCOUNT_SIZE, ...ComputerSizeSchema.options]
    : [...ComputerSizeSchema.options];
}

/**
 * What picking a menu value for a size setting does. Returning to "Same as yours" saves null,
 * unless the Space already follows its members and shows no size a computer kept for itself.
 */
export function pickComputerSize(
  value: string,
  setting: ComputerSizeSetting,
):
  | { kind: "save"; size: ComputerSize | null }
  | { kind: "upgrade"; size: ComputerSize }
  | { kind: "unchanged" } {
  if (value === SAME_AS_ACCOUNT_SIZE) {
    return setting.savedSize === null && setting.size === null
      ? { kind: "unchanged" }
      : { kind: "save", size: null };
  }
  const size = ComputerSizeSchema.safeParse(value);
  if (!size.success) return { kind: "unchanged" };
  const choice = computerSizeChoice(size.data, setting, setting.available);
  return choice === "unchanged" ? { kind: "unchanged" } : { kind: choice, size: size.data };
}

/** The vCPUs and memory each computer size provides. */
export const COMPUTER_SIZE_SPECS: Record<ComputerSize, { vcpus: number; memoryGb: number }> = {
  standard: { vcpus: 4, memoryGb: 8 },
  large: { vcpus: 8, memoryGb: 16 },
  xlarge: { vcpus: 16, memoryGb: 32 },
};
