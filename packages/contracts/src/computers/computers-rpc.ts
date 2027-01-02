import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";
import { botId } from "../rpc/inputs.js";
import { SettingsScopeSchema } from "../settings-scope.js";
import {
  AWAKE_HOURS,
  ComputerHomeVersionSchema,
  ComputerProviderSettingsSchema,
  ComputerProviderUpdateSchema,
  ComputerReleaseReasonSchema,
  ComputerScreenSchema,
  ComputerSignInCompleteSchema,
  ComputerSizeSchema,
  ComputerSizeSettingSchema,
  ComputerStatusSchema,
  ComputerUpdateSchema,
  LocalComputerSizeSchema,
  LocalComputerSizeSettingSchema,
} from "./computer.js";
import { ComputerCommandSchema } from "./computer-command.js";

const repairTarget = botId.extend({ expectedComputerId: Id.optional() });
const restartTarget = botId.extend({ expectedComputerId: Id });

export const computersRpc = {
  /** Admin choice of where new computers run, with that provider's connection settings. */
  computerProvider: {
    get: oc.output(ComputerProviderSettingsSchema),
    update: oc.input(ComputerProviderUpdateSchema).output(ComputerProviderSettingsSchema),
    /** The signed-in account's provider for Team Computers, over the default. */
    account: {
      get: oc.output(ComputerProviderSettingsSchema),
      update: oc.input(ComputerProviderUpdateSchema).output(ComputerProviderSettingsSchema),
      /** Connects a provider by signing in to it; `begin` answers where to send the browser. */
      signIn: {
        begin: oc
          .input(z.object({ provider: z.string().trim().min(1).max(64) }))
          .output(z.object({ url: z.string() })),
        complete: oc.input(ComputerSignInCompleteSchema).output(ComputerProviderSettingsSchema),
      },
    },
  },
  /** Null where sizes cannot be chosen: no plan prices them or the provider has one size. */
  cloudComputers: {
    /** Null where sizes cannot be chosen, or nothing the scope covers can be sized. */
    size: {
      get: oc
        .input(z.object({ scope: SettingsScopeSchema }))
        .output(ComputerSizeSettingSchema.nullable()),
      /** Null returns a Space to its members' own size; an account always has one. */
      set: oc
        .input(
          z
            .object({ scope: SettingsScopeSchema, size: ComputerSizeSchema.nullable() })
            .refine((input) => input.scope === "space" || input.size !== null),
        )
        .output(z.object({ ok: z.literal(true) })),
    },
  },
  /** The size of the account's bots' VMs on this machine; null where it has none. */
  localComputers: {
    size: {
      get: oc.output(LocalComputerSizeSettingSchema.nullable()),
      /** Changes only the values it is given. */
      set: oc.input(LocalComputerSizeSchema.partial()).output(z.object({ ok: z.literal(true) })),
    },
  },
  computer: {
    status: oc.input(botId).output(ComputerStatusSchema),
    boot: oc.input(botId).output(ComputerStatusSchema),
    keepAwake: oc
      .input(botId.extend({ computerId: Id, hours: z.literal(AWAKE_HOURS) }))
      .output(ComputerStatusSchema),
    localSize: {
      get: oc.input(botId).output(LocalComputerSizeSettingSchema.nullable()),
      set: oc
        .input(botId.extend(LocalComputerSizeSchema.partial().shape))
        .output(z.object({ ok: z.literal(true) })),
    },
    stop: oc.input(botId).output(ComputerStatusSchema),
    recover: oc.input(repairTarget).output(ComputerUpdateSchema),
    reset: oc.input(repairTarget).output(ComputerStatusSchema),
    /** Force-stops the computer without saving, then boots it again; recovers a wedged one. */
    restart: oc.input(restartTarget).output(ComputerStatusSchema),
    /** Deletes the computer's files and sign-ins for good, then starts it empty. */
    erase: oc.input(restartTarget).output(ComputerStatusSchema),
    update: oc.input(botId).output(ComputerUpdateSchema),
    updates: oc.output(z.array(ComputerUpdateSchema)),
    releaseInterrupted: oc
      .input(z.object({ id: Id, workersStopped: z.literal(true) }))
      .output(z.object({ ok: z.literal(true) })),
    dismissUpdate: oc.input(z.object({ id: Id })).output(z.object({ ok: z.literal(true) })),
    dismissDiskWarning: oc.input(botId).output(z.object({ ok: z.literal(true) })),
    /** Earlier saved copies of the computer's home, newest first. */
    homeVersions: oc.input(botId).output(z.array(ComputerHomeVersionSchema)),
    /** Makes an earlier copy current; the stopped computer gets it on its next start. */
    restoreHomeVersion: oc
      .input(z.object({ botId: Id, versionId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    takeover: oc
      .input(botId.extend({ existingLease: z.enum(["reject", "replace"]).optional() }))
      .output(z.object({ leaseId: Id, expiresAt: z.string() })),
    release: oc
      .input(
        z.object({
          botId: Id,
          reason: ComputerReleaseReasonSchema.optional(),
          /** The run a needs-you card answers; the release applies only while it waits on the caller. */
          runId: Id.optional(),
          /** The lease this page took; a late release from an old page leaves newer control alone. */
          leaseId: Id.optional(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    input: oc
      .input(
        z.object({
          botId: Id,
          kind: z.enum(["key", "pointer", "clipboard", "scroll"]),
          payload: z.record(z.string(), z.unknown()),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    files: oc
      .input(z.object({ botId: Id, path: z.string().default("/") }))
      .output(
        z.array(z.object({ path: z.string(), kind: z.enum(["file", "dir"]), size: z.number() })),
      ),
    readFile: oc
      .input(z.object({ botId: Id, path: z.string() }))
      .output(z.object({ path: z.string(), content: z.string() })),
    downloadFile: oc
      .input(z.object({ botId: Id, path: z.string().min(1) }))
      .output(z.object({ path: z.string(), contentBase64: z.string() })),
    uploadFile: oc
      .input(
        z.object({
          botId: Id,
          path: z.string().min(1),
          contentBase64: z.string(),
        }),
      )
      .output(z.object({ ok: z.literal(true) })),
    terminalUrl: oc.input(botId).output(z.object({ url: z.string().nullable() })),
    commands: oc
      .input(botId)
      .output(z.array(ComputerCommandSchema.extend({ createdAt: z.string() }))),
    /** A `preview` read leaves the computer's sleep schedule alone. */
    screenUrl: oc
      .input(
        botId.extend({
          preview: z.boolean().optional(),
          /** Request a non-interactive screen even when the viewer holds control. */
          viewOnly: z.boolean().optional(),
          /** Fail if this page's control lease no longer owns the screen. */
          controlLeaseId: Id.optional(),
        }),
      )
      .output(ComputerScreenSchema),
    /** A still of the screen as an image data URL, or null when the computer is not running. */
    preview: oc
      .input(
        z.object({
          botId: Id,
          /** The run a needs-you card shows; no image once that run stops waiting. */
          runId: Id.optional(),
        }),
      )
      .output(z.object({ image: z.string().nullable() })),
    heartbeat: oc
      .input(botId.extend({ controlLeaseId: Id.optional(), userInput: z.boolean().optional() }))
      .output(z.object({ ok: z.literal(true) })),
  },
};
