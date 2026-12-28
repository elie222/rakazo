/** Tool errors a bot reads when media is refused, so it can tell the user why. */
export const MEDIA_REFUSALS = {
  unavailable: "Media generation is unavailable.",
  videoReference: "referenceImage must match exactly one attached picture's filename.",
  videoReferenceUnsupported: "The selected video model cannot use a reference picture.",
  trial: "Image and video generation is unavailable during a trial. It starts with the paid plan.",
  balance: (kind: "image" | "video") =>
    `Not enough credits for this ${kind}. The owner can add credits in Billing.`,
  limit: (kind: "image" | "video") =>
    `This plan's included ${kind} usage is used up this month. The owner can add credits in Billing.`,
};
