export interface SharedPrivateRoutineAccess {
  actorUserId: string;
  routineOwnerId: string;
  isSpaceOwner: boolean;
}

/**
 * Only the routine's owner or a Space owner may create, edit, or pause a routine
 * shared with every member of a private-per-member bot.
 */
export function canManageSharedPrivateRoutine(access: SharedPrivateRoutineAccess): boolean {
  return access.isSpaceOwner || access.actorUserId === access.routineOwnerId;
}

/**
 * Resolves the deduplicated member IDs who should receive a fan-out copy in
 * their private chat with the bot. Excludes the routine owner (who already gets
 * the run's own chat output) and any member who muted the routine.
 */
export function sharedPrivateRoutineRecipients(input: {
  memberUserIds: readonly string[];
  ownerUserId: string;
  mutedUserIds?: ReadonlySet<string> | readonly string[];
}): string[] {
  const muted =
    input.mutedUserIds instanceof Set ? input.mutedUserIds : new Set(input.mutedUserIds ?? []);
  const seen = new Set<string>();
  const recipients: string[] = [];

  for (const rawId of input.memberUserIds) {
    const userId = rawId.trim();
    if (!userId || userId === input.ownerUserId || muted.has(userId) || seen.has(userId)) {
      continue;
    }
    seen.add(userId);
    recipients.push(userId);
  }
  return recipients;
}

export interface SharedPrivateRoutineFanoutResult {
  delivered: string[];
  failed: Array<{ userId: string; error: string }>;
}

/**
 * Delivers one shared routine's result to each recipient's private chat thread.
 * Per-member delivery errors are isolated so one failure never blocks the others.
 */
export async function deliverSharedPrivateRoutineResult(input: {
  recipients: readonly string[];
  ensureMemberThread: (userId: string) => Promise<string>;
  postToThread: (threadId: string, userId: string) => Promise<void>;
}): Promise<SharedPrivateRoutineFanoutResult> {
  const delivered: string[] = [];
  const failed: Array<{ userId: string; error: string }> = [];

  for (const userId of input.recipients) {
    try {
      const threadId = await input.ensureMemberThread(userId);
      await input.postToThread(threadId, userId);
      delivered.push(userId);
    } catch (error) {
      failed.push({
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { delivered, failed };
}
