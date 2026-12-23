export const SUGGEST_TEAM_LEARNING_DESCRIPTION =
  "Suggest general know-how from this private chat for your own memory, which every member's chat reads: how the team does something, a fact about a shared tool or process, or a correction to what you know. Your creator or a Space owner reviews it, and it reaches other members only once they approve. Write it as one short, lasting fact that holds for anyone, with nothing about this member or any other person: no names, contact details, health, money, feelings, opinions or private circumstances. Save this member's own details with remember instead. After suggesting, tell the member you suggested it for review.";

export const SUGGEST_TEAM_LEARNING_CONTENT_DESCRIPTION =
  "One short, lasting fact in a plain sentence that holds for any member, with no personal details.";

export const TEAM_LEARNING_SUGGESTED_NOTE =
  "Suggested for review. Tell the member you suggested it; other members see it only once it is approved.";

export const TEAM_LEARNING_ALREADY_SUGGESTED_NOTE =
  "This learning is already waiting for review. Tell the member it was suggested.";

export const TEAM_LEARNING_TOO_MANY_PENDING =
  "Many suggestions from this member are already waiting for review. Do not suggest more until a reviewer settles them; tell the member.";

export const TEAM_LEARNING_CONTENT_REQUIRED = "content is required";

export const TEAM_LEARNING_CONTAINS_CREDENTIALS =
  "A suggestion cannot contain credentials. Leave the secret out.";

export function teamLearningTooLong(maxLength: number): string {
  return `Keep it under ${maxLength} characters: one short fact.`;
}

export const TEAM_LEARNING_OUTSIDE_PRIVATE_CHAT =
  "suggest_team_learning is only for private chats. Use remember here.";

/** The push a reviewer gets, in their own chat with the bot. */
export function memorySuggestionNotice(content: string): string {
  return `Suggested learning: ${content}`;
}
