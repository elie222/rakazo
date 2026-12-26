import * as z from "zod";

/** Null leaves the choice with the device, including its existing saved preference. */
export const ChatPreferencesSchema = z.object({
  composerModelPicker: z.boolean().nullable().default(null),
  streamReplies: z.boolean().nullable().default(null),
});
export type ChatPreferences = z.infer<typeof ChatPreferencesSchema>;

export const ChatPreferencesPatchSchema = z.strictObject({
  composerModelPicker: z.boolean().optional(),
  streamReplies: z.boolean().optional(),
});
export type ChatPreferencesPatch = z.infer<typeof ChatPreferencesPatchSchema>;

export const AccountChatPreferencesSchema = ChatPreferencesSchema.extend({
  shortReplies: z.boolean().optional(),
  unifiedInbox: z.boolean().optional(),
  // Older servers omit this field, so clients can hide the unsupported switch.
  notificationSounds: z.boolean().optional(),
  // Account-only, like the sound switch: a bot never turns off the link prompt for its owner.
  openLinksWithoutPrompt: z.boolean().optional(),
});

export const AccountChatPreferencesPatchSchema = ChatPreferencesPatchSchema.extend({
  shortReplies: z.boolean().optional(),
  unifiedInbox: z.boolean().optional(),
  notificationSounds: z.boolean().optional(),
  openLinksWithoutPrompt: z.boolean().optional(),
});
export type AccountChatPreferencesPatch = z.infer<typeof AccountChatPreferencesPatchSchema>;

/**
 * Deprecated account-level setting. Per-bot rendering uses avatarSet. Kept for older
 * app versions; the legacy settings endpoint still always reports "organic".
 */
export const AvatarStyleSchema = z.enum(["robot", "organic"]);

/** True for an IANA timezone this runtime can format in, such as "Pacific/Auckland". */
export function isValidTimeZone(value: string): boolean {
  // Intl also accepts fixed offsets, which are not IANA timezone names.
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const TimeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isValidTimeZone, { message: "Unknown timezone" });

/** An app language code, such as "es", "pt-BR" or "zh-TW". */
export const AppLocaleSchema = z.enum([
  "en",
  "de",
  "ko",
  "tr",
  "hi",
  "pt-BR",
  "zh-CN",
  "zh-TW",
  "es",
  "ru",
  "fr",
  "ar",
  "he",
  "id",
  "it",
  "nl",
  "ja",
  "pl",
  "sv",
  "th",
  "uk",
  "vi",
]);
