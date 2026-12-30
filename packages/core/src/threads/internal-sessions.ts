export type InternalSession = {
  id: string;
  topicKey: string;
  label: string;
  lastActiveAt: string;
  archived?: boolean;
};

export type InternalSessionSelection =
  | { action: "resume"; session: InternalSession }
  | { action: "create"; topicKey: string; label: string }
  | { action: "direct" };

export type InternalSessionMessage = {
  internalSessionId?: string | null;
  shared?: boolean;
};

/**
 * Normalize a free-form topic label into a stable kebab-case session key.
 */
export function createInternalSessionKey(topic: string): string {
  return topic
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Select whether an incoming turn resumes an existing non-archived internal session,
 * starts a new durable session, or runs directly without creating a session.
 */
export function selectInternalSession(
  sessions: readonly InternalSession[],
  input: {
    sessionId?: string | null;
    topic?: string | null;
    createIfMissing?: boolean;
  },
): InternalSessionSelection {
  const active = sessions.filter((s) => !s.archived);

  if (input.sessionId) {
    const byId = active.find((s) => s.id === input.sessionId);
    if (byId) return { action: "resume", session: byId };
  }

  const label = input.topic?.trim() ?? "";
  const topicKey = label ? createInternalSessionKey(label) : "";
  if (topicKey) {
    const matches = active
      .filter((s) => s.topicKey === topicKey)
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
    if (matches[0]) return { action: "resume", session: matches[0] };
    if (input.createIfMissing) return { action: "create", topicKey, label };
  }

  return { action: "direct" };
}

/**
 * Keep only messages belonging to the selected internal session (plus explicitly shared context).
 * Prevents unrelated task-specific facts from leaking across isolated sessions.
 */
export function scopeMessagesToInternalSession<T extends InternalSessionMessage>(
  messages: readonly T[],
  sessionId: string | null | undefined,
): T[] {
  if (!sessionId) return messages.filter((m) => !m.internalSessionId || m.shared === true);
  return messages.filter((m) => m.internalSessionId === sessionId || m.shared === true);
}
