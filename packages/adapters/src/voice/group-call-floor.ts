export interface GroupCallParticipant {
  botId: string;
  name: string;
}

export interface SelectGroupCallSpeakerInput {
  participants: readonly GroupCallParticipant[];
  /** Bot IDs resolved by a router or mention check as explicitly addressed in this turn. */
  addressedBotIds?: readonly string[];
  /** The bot that spoke on the previous turn, if any. */
  lastSpeakerId?: string | null;
  /** Keep the floor with the last speaker when nobody specific was addressed. */
  keepCurrentSpeaker?: boolean;
}

export interface GroupCallSpeakerSelection {
  botId: string;
  name: string;
  reason: "addressed" | "current_speaker" | "round_robin" | "first_available";
}

/**
 * Pick a single bot to take the floor in a multi-bot group call (#7059) so every
 * participant does not consume tokens on every turn.
 */
export function selectGroupCallSpeaker(
  input: SelectGroupCallSpeakerInput,
): GroupCallSpeakerSelection | null {
  if (input.participants.length === 0) return null;

  const byId = new Map(input.participants.map((p) => [p.botId, p]));
  for (const addressedId of input.addressedBotIds ?? []) {
    const match = byId.get(addressedId);
    if (match) {
      return { botId: match.botId, name: match.name, reason: "addressed" };
    }
  }

  if (input.lastSpeakerId) {
    if (input.keepCurrentSpeaker) {
      const current = byId.get(input.lastSpeakerId);
      if (current) {
        return { botId: current.botId, name: current.name, reason: "current_speaker" };
      }
    }
    const index = input.participants.findIndex((p) => p.botId === input.lastSpeakerId);
    if (index >= 0) {
      const next = input.participants[(index + 1) % input.participants.length]!;
      return { botId: next.botId, name: next.name, reason: "round_robin" };
    }
  }

  const first = input.participants[0]!;
  return { botId: first.botId, name: first.name, reason: "first_available" };
}

/**
 * Format a single group-call turn for saving back into the group chat transcript.
 */
export function formatGroupCallTranscriptLine(speakerName: string, text: string): string {
  const speaker = speakerName.trim() || "Unknown";
  const body = text.trim();
  return body ? `${speaker}: ${body}` : `${speaker}:`;
}
