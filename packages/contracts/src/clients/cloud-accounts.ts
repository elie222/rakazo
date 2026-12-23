import * as z from "zod";

/** The server defaults a cloud account's token sets, besides app integrations. */
const CloudAccountPartSchema = z.enum(["computers", "model"]);

/** A cloud whose one token runs the server's computers, default model and app integrations. */
export const CloudAccountSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** How the cloud's tokens start, for an empty token field. */
  keyPlaceholder: z.string().optional(),
  /** Computers, the default model and apps all run on this cloud. */
  connected: z.boolean(),
  /** At least one of them still uses this cloud, so it can be disconnected. */
  inUse: z.boolean(),
  /** Another provider an admin chose for these, which connecting replaces. */
  replaces: z.array(CloudAccountPartSchema),
});
export type CloudAccount = z.infer<typeof CloudAccountSchema>;

export const CloudAccountConnectSchema = z.object({
  provider: z.string().trim().min(1).max(64),
  token: z.string().trim().min(1).max(4096),
  /** The admin confirmed replacing the providers in `replaces`. */
  replace: z.boolean().optional(),
});
export type CloudAccountConnect = z.infer<typeof CloudAccountConnectSchema>;
