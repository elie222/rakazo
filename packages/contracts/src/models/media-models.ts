import { z } from "zod";
import { Id } from "../ids.js";

/** Which media a chosen model makes; stored beside the model roles, one choice each. */
export const MediaModelRoleSchema = z.enum(["image", "video"]);
export type MediaModelRole = z.infer<typeof MediaModelRoleSchema>;

const MediaModelChoiceSchema = z.object({
  credentialId: Id,
  modelId: z.string().min(1).max(200),
});
export type MediaModelChoice = z.infer<typeof MediaModelChoiceSchema>;

/** A model one connection makes; `provider` and `modelId` are how its usage is recorded. */
export const MediaModelOptionSchema = MediaModelChoiceSchema.extend({
  label: z.string(),
  provider: z.string(),
  connectionLabel: z.string(),
});
export type MediaModelOption = z.infer<typeof MediaModelOptionSchema>;

/**
 * The models the member's own connections offer for one kind of media, and the one bots use:
 * the chosen one, else the main model when it makes that media, else the newest connection's
 * default. `selected: null` means no dedicated override (using the main model if `usesMainModel`,
 * otherwise off).
 */
export const MediaModelRoleViewSchema = z.object({
  options: z.array(MediaModelOptionSchema),
  /** Connections that require the owner to supply a model ID instead of offering a catalog. */
  customConnections: z
    .array(
      MediaModelOptionSchema.pick({ credentialId: true, connectionLabel: true, provider: true }),
    )
    .optional(),
  selected: MediaModelChoiceSchema.nullable(),
  /** True when the member's main model itself handles this media when no override is set. */
  usesMainModel: z.boolean().optional(),
});
export type MediaModelRoleView = z.infer<typeof MediaModelRoleViewSchema>;

export const MediaModelsViewSchema = z.object({
  image: MediaModelRoleViewSchema,
  video: MediaModelRoleViewSchema,
});
export type MediaModelsView = z.infer<typeof MediaModelsViewSchema>;
