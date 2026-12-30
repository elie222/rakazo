export const TEMPLATE_INTERVIEW_DEFAULT_TOPICS = [
  "scope of work and main responsibilities",
  "preferred writing style and level of detail",
  "where the work lives (apps, folders, channels, or tools)",
] as const;

/**
 * Build a concise onboarding interview prompt for a newly created template bot.
 * Asks the bot to collect 2–3 key preferences before updating its own instructions
 * and starting recurring work.
 */
export function buildTemplateInterviewPrompt(input: {
  templateName: string;
  topics?: readonly string[];
}): string {
  const topics = (input.topics?.length ? input.topics : TEMPLATE_INTERVIEW_DEFAULT_TOPICS)
    .map((topic) => topic.trim())
    .filter(Boolean)
    .slice(0, 3);
  const bullets = topics.map((topic) => `- ${topic}`).join("\n");
  return [
    `You were just created from the "${input.templateName.trim()}" template.`,
    "Before starting work, run a short onboarding interview in one friendly message covering:",
    bullets,
    "After the user replies, save their preferences to your instructions and memory, then begin.",
  ].join("\n");
}
