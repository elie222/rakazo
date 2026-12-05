import { oc } from "@orpc/contract";
import * as z from "zod";
import { Id } from "../ids.js";
import { settingsScopeInput } from "../settings-scope.js";
import { LoginField } from "./bot-secrets.js";
import { ProviderConnectionId } from "./external-credentials.js";

/**
 * Saving a new login into a paired credential provider instead of the vault. The provider holds the
 * request until its owner approves it on the provider's own machine, then lists it in its catalog,
 * and the login fills from there like any provider login. Rakazo keeps no copy of the values, and
 * only a signed-in person saves, never a bot.
 */

export const ProviderSaveState = z.enum(["pending", "saved", "rejected", "expired"]);
export type ProviderSaveState = z.infer<typeof ProviderSaveState>;

export const ANY_LOGIN_BOT = "*";

/** A strict login bot's id, or `*` for any login bot. */
export const ProviderSaveBot = z.union([Id, z.literal(ANY_LOGIN_BOT)]);

/** Where a new login goes when it isn't the vault: a provider, and which bot may use it. */
export type ProviderSaveTo = { connectionId: string; label: string; bot: string };

export const ProviderSaveRequestId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

export const ProviderSaveView = z.object({
  requestId: ProviderSaveRequestId,
  connectionId: z.string(),
  title: z.string(),
  site: z.string(),
  state: ProviderSaveState,
  /** The short code the provider shows with the request, so its owner approves the right one. */
  code: z.string().nullable(),
  expiresAt: z.string().nullable(),
  /** The vault login made from the provider's item, once saved and listed. */
  login: z.string().nullable(),
});
export type ProviderSaveView = z.infer<typeof ProviderSaveView>;

export const ProviderSaveTargets = z.object({
  providers: z.array(z.object({ connectionId: ProviderConnectionId, label: z.string() })),
  bots: z.array(z.object({ botId: Id, name: z.string() })),
});
export type ProviderSaveTargets = z.infer<typeof ProviderSaveTargets>;

/** The provider shows the title and fields to its owner, so they carry no control characters. */
const withoutControl = (text: string) => !/\p{Cc}/u.test(text);

export const ProviderSaveInput = settingsScopeInput
  .extend({
    connectionId: ProviderConnectionId,
    bot: ProviderSaveBot,
    site: z.string().max(2048),
    title: z.string().trim().max(120).refine(withoutControl).optional(),
    fields: z
      .array(
        LoginField.refine((field) => withoutControl(field.label) && withoutControl(field.value)),
      )
      .min(1)
      .max(8),
    otp: z.string().max(1024).optional(),
  })
  .strict();
export type ProviderSaveInput = z.infer<typeof ProviderSaveInput>;

/** `requestSave` needs a recent identity confirmation on this session, as pairing does. */
export const providerSaveContract = {
  /** Paired providers that save, and the login bots a saved login may be offered to. */
  saveTargets: oc.input(settingsScopeInput.optional()).output(ProviderSaveTargets),
  requestSave: oc.input(ProviderSaveInput).output(ProviderSaveView),
  saveStatus: oc
    .input(z.object({ requestId: ProviderSaveRequestId }).strict())
    .output(ProviderSaveView),
  /** This vault's saves: waiting ones, and those that ended within the hour. */
  saves: oc.input(settingsScopeInput.optional()).output(z.array(ProviderSaveView)),
};
