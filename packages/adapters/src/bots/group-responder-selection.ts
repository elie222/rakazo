export interface GroupResponderCandidate {
  id: string;
  name: string;
  description?: string | null;
}

export interface GroupResponderSelectionInput {
  candidates: readonly GroupResponderCandidate[];
  mentionedBotIds?: readonly string[];
  messageText: string;
  recentHistory?: readonly string[];
  decide: (input: {
    messageText: string;
    recentHistory: readonly string[];
    candidates: readonly GroupResponderCandidate[];
  }) => Promise<readonly string[]>;
  timeoutMs?: number;
}

export interface GroupResponderSelectionResult {
  botIds: string[];
  source: "mentions" | "decision" | "fallback_all";
}

const DEFAULT_SELECTION_TIMEOUT_MS = 2_500;
const MAX_HISTORY_LINES = 10;

/**
 * Selects which bots in a group chat should respond to a message.
 * - Explicit mentions always win without calling the decision model.
 * - Single-bot groups skip the decision model.
 * - Decision model outputs are strictly filtered to known candidate IDs.
 * - Timeout, error, or an empty selection fails open to all candidates so no
 *   group message is silently dropped.
 */
export async function selectGroupResponders(
  input: GroupResponderSelectionInput,
): Promise<GroupResponderSelectionResult> {
  const allIds = input.candidates.map((candidate) => candidate.id);
  const valid = new Set(allIds);

  if (input.mentionedBotIds && input.mentionedBotIds.length > 0) {
    const mentioned = [...new Set(input.mentionedBotIds.filter((id) => valid.has(id)))];
    if (mentioned.length > 0) {
      return { botIds: mentioned, source: "mentions" };
    }
  }

  if (allIds.length <= 1) {
    return { botIds: allIds, source: "fallback_all" };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_SELECTION_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });

  try {
    const selected = await Promise.race([
      input.decide({
        messageText: input.messageText.trim(),
        recentHistory: (input.recentHistory ?? []).slice(-MAX_HISTORY_LINES),
        candidates: input.candidates,
      }),
      timeout,
    ]);
    if (!selected) {
      return { botIds: allIds, source: "fallback_all" };
    }
    const filtered = [...new Set(selected.filter((id) => valid.has(id)))];
    if (filtered.length === 0) {
      return { botIds: allIds, source: "fallback_all" };
    }
    return { botIds: filtered, source: "decision" };
  } catch {
    return { botIds: allIds, source: "fallback_all" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
