import * as z from "zod";
import { CreateBotInput, ListedBotSchema } from "../bots/bot.js";
import { UpdateBotInput } from "../bots/update-bot.js";
import { Id } from "../ids.js";
import { OrganizationRoleSchema } from "../spaces/organization.js";

/** An organization as the public API shows it to one of its members. */
export const ManagedOrganizationSchema = z.object({
  id: Id,
  name: z.string(),
  role: OrganizationRoleSchema,
  /** Where the person lands in it; always one of their Spaces. */
  defaultSpaceId: Id,
});
export type ManagedOrganization = z.infer<typeof ManagedOrganizationSchema>;

/** A Space as the public API shows it to one of its members. */
export const ManagedSpaceSchema = z.object({
  id: Id,
  name: z.string(),
  organizationId: Id,
  isDefault: z.boolean(),
  /** True when the person owns the Space, so may rename or delete it. */
  canManage: z.boolean(),
});
export type ManagedSpace = z.infer<typeof ManagedSpaceSchema>;

/**
 * A bot's general settings. `createdByYou` tells a member which bots they may delete: the app
 * also lets a Space owner delete any bot in their Space.
 */
export const ManagedBotSchema = ListedBotSchema.pick({
  id: true,
  spaceId: true,
  name: true,
  description: true,
  instructions: true,
  color: true,
  notifyOnFinish: true,
  computerMode: true,
  modelProvider: true,
  modelId: true,
  thinkingLevel: true,
  conversationMode: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
}).extend({ createdByYou: z.boolean() });
export type ManagedBot = z.infer<typeof ManagedBotSchema>;

/** Organization and Space names share the app's 60-character rule. */
const ManagedNameSchema = z.string().trim().min(1).max(60);

export const ManagedNameInputSchema = z.object({ name: ManagedNameSchema });
export type ManagedNameInput = z.infer<typeof ManagedNameInputSchema>;

export const CreateManagedBotInputSchema = CreateBotInput.pick({
  name: true,
  description: true,
  instructions: true,
  notifyOnFinish: true,
  color: true,
  computerMode: true,
});
export type CreateManagedBotInput = z.infer<typeof CreateManagedBotInputSchema>;

/** A bot's general settings; a private bot stays its creator's or a Space owner's to change. */
export const UpdateManagedBotInputSchema = z
  .object({
    name: UpdateBotInput.shape.name,
    description: UpdateBotInput.shape.description,
    instructions: UpdateBotInput.shape.instructions,
    notifyOnFinish: UpdateBotInput.shape.notifyOnFinish,
    color: UpdateBotInput.shape.color,
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "Provide at least one setting to update",
  });
export type UpdateManagedBotInput = z.infer<typeof UpdateManagedBotInputSchema>;
