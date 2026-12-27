import { oc } from "@orpc/contract";
import * as z from "zod";
import { TimeZoneSchema } from "../account/preferences.js";
import { PageRoutineActionInput, PageRoutineActionRevision } from "../artifacts/page-abilities.js";
import { Id, IsoDate, ThinkingLevelSchema } from "../ids.js";
import { botId } from "../rpc/inputs.js";
import {
  ROUTINE_HISTORY_PAGE_SIZE,
  RoutineHistorySchema,
  RoutineRunCursorSchema,
} from "../runs/runs.js";
import { GroupSchema } from "../spaces/groups.js";
import {
  CreateRoutineInput,
  ROUTINE_MENTION_BATCH_MAX,
  ROUTINE_TRIGGER_REQUIRED,
  RoutineDeliverySchema,
  RoutineEmailSendersSchema,
  RoutineEventFiltersSchema,
  RoutineSchema,
  RoutineWatchSettingsSchema,
} from "./routine.js";
import { RoutineSubscriptionsSchema } from "./routine-subscriptions.js";
import { McpRoutineEventTypeSchema } from "./routine-watch.js";

export const routinesRpc = {
  routines: {
    deliveryGroups: oc
      .input(botId)
      .output(z.array(GroupSchema.pick({ id: true, name: true, threadId: true, members: true }))),
    mcpEventServers: oc.input(botId).output(z.array(z.object({ id: Id, name: z.string() }))),
    mcpEventTypes: oc
      .input(z.object({ botId: Id, serverId: Id }))
      .output(z.array(McpRoutineEventTypeSchema)),
    listForMentions: oc
      .input(z.object({ botIds: z.array(Id).min(1).max(ROUTINE_MENTION_BATCH_MAX) }))
      .output(z.array(z.object({ botId: Id, routines: z.array(RoutineSchema) }))),
    list: oc
      .input(botId.extend({ includeActiveRuns: z.boolean().optional() }))
      .output(z.array(RoutineSchema)),
    stopRun: oc
      .input(botId.extend({ routineId: Id, runId: Id }))
      .output(z.object({ ok: z.literal(true) })),
    history: oc
      .input(
        z.object({
          routineId: Id,
          before: RoutineRunCursorSchema.optional(),
          limit: z.number().int().min(1).max(ROUTINE_HISTORY_PAGE_SIZE).optional(),
        }),
      )
      .output(RoutineHistorySchema),
    create: oc.input(CreateRoutineInput).output(RoutineSchema),
    update: oc
      .input(
        z
          .object({
            routineId: Id,
            name: z.string().min(1).optional(),
            prompt: z.string().min(1).optional(),
            crons: z.array(z.string().min(1)).optional(),
            timezone: TimeZoneSchema.optional(),
            active: z.boolean().optional(),
            notify: z.boolean().optional(),
            inChat: z.boolean().optional(),
            sendToMessagingApp: z.boolean().optional(),
            resultDelivery: RoutineDeliverySchema.optional(),
            expectedResultDelivery: RoutineDeliverySchema.optional(),
            /**
             * Only the owner of the routine and its bot, with a computer paired, may send it. Turning
             * it on approves `prompt`, the text the editor shows, so it must come with it.
             */
            useComputer: z.boolean().optional(),
            webhookEnabled: z.boolean().optional(),
            githubEnabled: z.boolean().optional(),
            messageProvider: z
              .string()
              .min(1)
              .max(50)
              .regex(/^[a-z0-9._-]+$/i)
              .nullable()
              .optional(),
            /** Null removes the email trigger. */
            emailSenders: RoutineEmailSendersSchema.nullable().optional(),
            /** Replaces every trigger's condition; `{}` lets every event start it again. */
            eventFilters: RoutineEventFiltersSchema.optional(),
            /** Replaces all event subscriptions; `[]` clears event triggers. */
            subscriptions: RoutineSubscriptionsSchema.optional(),
            /** The editor's original list, checked before replacing subscriptions. */
            expectedSubscriptions: RoutineSubscriptionsSchema.optional(),
            /** Null clears the routine's own model and runs it on the bot's. */
            modelProvider: z.string().trim().min(1).max(80).nullable().optional(),
            modelId: z.string().trim().min(1).max(200).nullable().optional(),
            thinkingLevel: ThinkingLevelSchema.nullable().optional(),
            /** ISO datetime to arm a never-run one-shot. */
            runAt: IsoDate.optional(),
            /** Null removes the change trigger. */
            watch: RoutineWatchSettingsSchema.nullable().optional(),
            endsAt: IsoDate.nullable().optional(),
          })
          .superRefine((value, ctx) => {
            const clearingLegacyEvents =
              value.webhookEnabled === false &&
              value.githubEnabled === false &&
              value.messageProvider === null &&
              value.emailSenders === null;
            const clearingSubscriptions =
              value.subscriptions !== undefined && value.subscriptions.length === 0;
            if (
              value.crons &&
              value.crons.length === 0 &&
              value.watch === null &&
              (clearingSubscriptions || (value.subscriptions === undefined && clearingLegacyEvents))
            ) {
              ctx.addIssue({
                code: "custom",
                message: ROUTINE_TRIGGER_REQUIRED,
                path: ["crons"],
              });
            }
          }),
      )
      .output(RoutineSchema),
    remove: oc.input(z.object({ routineId: Id })).output(z.object({ ok: z.literal(true) })),
    testRun: oc
      .input(
        z.object({
          routineId: Id,
          clientNonce: z.string().min(1).max(200).optional(),
        }),
      )
      // groupId is the group chat the run went to, null when it ran in the bot's own chat.
      .output(z.object({ runId: Id, groupId: Id.nullable() })),
    runFromPage: oc
      .input(
        PageRoutineActionInput.extend({
          revision: PageRoutineActionRevision,
          clientNonce: z.uuid(),
        }),
      )
      .output(z.object({ runId: Id, groupId: Id.nullable() })),
  },
};
