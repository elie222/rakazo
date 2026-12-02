import * as z from "zod";

export const LocationActions = { get_current_location: z.strictObject({}) };

export const LocationOperation = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("get_current_location"),
    input: LocationActions.get_current_location,
  }),
]);
export type LocationOperation = z.infer<typeof LocationOperation>;

/** One fix from the device the owner is chatting from, kept only by the run that asked. */
export const LocationFix = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracyMeters: z.number().positive().optional(),
  capturedAt: z.iso.datetime({ offset: true }),
});
export type LocationFix = z.infer<typeof LocationFix>;

export const LocationResults = { get_current_location: LocationFix };
