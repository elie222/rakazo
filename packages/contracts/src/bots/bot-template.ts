import * as z from "zod";
import { Id } from "../ids.js";
import {
  BOT_DESCRIPTION_MAX_LENGTH,
  BOT_INSTRUCTIONS_MAX_LENGTH,
  BOT_NAME_MAX_LENGTH,
  BotSchema,
} from "./bot.js";

const slug = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(64);

/**
 * A reviewed, ready-made bot: instructions, skills and routines that install paused, plus the
 * apps it works best with. Strict, and with no field for keys, memory, history, models or
 * servers, so a template cannot carry anything personal or secret.
 */
export const BotTemplateSchema = z.strictObject({
  id: slug,
  /** Bumped on any content change, so a create from an older preview is refused. */
  version: z.number().int().positive(),
  name: z.string().min(1).max(BOT_NAME_MAX_LENGTH),
  /** One line. */
  summary: z.string().min(1).max(120),
  /** Markdown: an example of what the bot sends, shown before anything is created. */
  sample: z.string().min(1).max(2000),
  description: z.string().max(BOT_DESCRIPTION_MAX_LENGTH),
  instructions: z.string().min(1).max(BOT_INSTRUCTIONS_MAX_LENGTH),
  skills: z
    .array(
      z.strictObject({
        // Words a routine can mention as `@Name`.
        name: z
          .string()
          .regex(/^[A-Za-z][\w-]*(?: [A-Za-z][\w-]*){0,5}$/)
          .max(64),
        description: z.string().min(1).max(2000),
        body: z.string().min(1).max(20_000),
      }),
    )
    .max(5),
  routines: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(80),
        prompt: z.string().min(1).max(4000),
        crons: z.array(z.string().min(1)).min(1).max(5),
      }),
    )
    .max(5),
  /** Connection catalog slugs; the bot asks for any that are missing and works without them. */
  apps: z.array(slug).max(6),
  /** Skills the sharer's routines mention that the template leaves out, so a shorter name never stands in for them. */
  leftOutSkills: z.array(z.string().min(1).max(64)).max(20).optional(),
});
export type BotTemplate = z.infer<typeof BotTemplateSchema>;

export const BotTemplateListingSchema = BotTemplateSchema.extend({
  /** The bot an earlier create made, while it exists. */
  botId: z.string().nullable(),
  /** Shared by someone on this server and approved by its admins, rather than built in. */
  community: z.boolean().optional(),
});
export type BotTemplateListing = z.infer<typeof BotTemplateListingSchema>;

export const CreateBotFromTemplateInput = z.strictObject({
  templateId: slug,
  /** The version the user saw. */
  version: z.number().int().positive(),
  /** The bot's name as the preview showed it, in the user's language. */
  name: z.string().trim().min(1).max(BOT_NAME_MAX_LENGTH).optional(),
});

export const CreateBotFromTemplateOutput = z.object({
  bot: BotSchema,
  /** False when the template's bot already existed and was returned instead. */
  created: z.boolean(),
});

/** What sharing a bot lists: its configuration as a template, before an id and version. */
export const BotTemplateContentSchema = BotTemplateSchema.omit({ id: true, version: true });
export type BotTemplateContent = z.infer<typeof BotTemplateContentSchema>;

/** A community template's id: one listing per shared bot, whatever its versions. */
export const SHARED_BOT_TEMPLATE_PREFIX = "shared-";

export const BotTemplateShareStatusSchema = z.enum(["pending", "approved", "rejected"]);
export type BotTemplateShareStatus = z.infer<typeof BotTemplateShareStatusSchema>;

export const BotTemplateShareSchema = z.object({
  id: Id,
  status: BotTemplateShareStatusSchema,
  /** Why an admin turned it down. */
  reason: z.string().nullable(),
  template: BotTemplateContentSchema,
  createdAt: z.string(),
});
export type BotTemplateShare = z.infer<typeof BotTemplateShareSchema>;

/** A bot's sharing: what it would share now, its latest request, and whether a version is listed. */
export const BotTemplateSharingSchema = z.object({
  // A bot can have no name or instructions yet; sharing it is refused until it has both.
  draft: BotTemplateContentSchema.omit({ summary: true, sample: true, apps: true }).extend({
    name: z.string().max(BOT_NAME_MAX_LENGTH),
    instructions: z.string().max(BOT_INSTRUCTIONS_MAX_LENGTH),
  }),
  /** Identifies `draft`, so sending can be refused once the bot has changed since it was shown. */
  fingerprint: z.string(),
  latest: BotTemplateShareSchema.nullable(),
  listed: z.boolean(),
});
export type BotTemplateSharing = z.infer<typeof BotTemplateSharingSchema>;

/** The owner writes what the listing shows; the rest is read from the bot when it is shared. */
export const ShareBotTemplateInput = z.strictObject({
  botId: Id,
  /** The `fingerprint` of the draft the owner reviewed. */
  fingerprint: z.string(),
  summary: z.string().trim().min(1).max(120),
  sample: z.string().trim().min(1).max(2000),
});

export const ReviewBotTemplateShareInput = z.discriminatedUnion("decision", [
  z.strictObject({ id: Id, decision: z.literal("approve") }),
  z.strictObject({
    id: Id,
    decision: z.literal("reject"),
    reason: z.string().trim().min(1).max(1000),
  }),
]);
export type ReviewBotTemplateShare = z.infer<typeof ReviewBotTemplateShareInput>;

/** Import keys a template's bot is recorded under; agent imports cannot use them. */
export const BOT_TEMPLATE_IMPORT_KEY_PREFIX = "template:";

/** Sent as the error's `data.reason` when the template changed after it was shown. */
export const BOT_TEMPLATE_CHANGED = "template_changed";

export function isBotTemplateChanged(error: unknown): boolean {
  const data = error && typeof error === "object" && "data" in error ? error.data : undefined;
  return Boolean(
    data && typeof data === "object" && "reason" in data && data.reason === BOT_TEMPLATE_CHANGED,
  );
}
