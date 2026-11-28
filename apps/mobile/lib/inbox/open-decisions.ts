import type { RunActivityRow, ThreadMessage } from "@rakazo/contracts";
import { chatSnoozed } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { rpc } from "../api/api";
import type { InboxItem } from "./inbox-spaces";
import { inboxSignal } from "./inbox-spaces";
import type { InboxSignal } from "./offscreen-unreads";

/** A question, approval or form a bot is stopped on, which only the person can answer. */
export type OpenDecision = {
  run: RunActivityRow;
  messageId: string;
  text: string;
};

type DecisionMessage = Pick<ThreadMessage, "id" | "seq" | "runId" | "blocks">;

/**
 * The decision a waiting run is stopped on, or null when there is none to make. A run's waiting
 * status alone is not enough: a run can be left waiting after the chat moved on, so the decision
 * must be the chat's newest message, from that same run, with a card still marked pending.
 */
export function openDecision(
  run: Pick<RunActivityRow, "runId" | "status">,
  messages: readonly DecisionMessage[],
  now = Date.now(),
): { messageId: string; text: string; expiresAt?: string } | null {
  // A tool's question is answered while its run keeps running; a bot's own ask stops the run.
  const waiting = run.status === "waiting_input";
  if (!waiting && run.status !== "running") return null;
  const newest = messages.reduce<DecisionMessage | undefined>(
    (latest, message) => (!latest || message.seq > latest.seq ? message : latest),
    undefined,
  );
  if (!newest || newest.runId !== run.runId) return null;
  for (const block of newest.blocks) {
    if (waiting && block.kind === "ask" && block.status === "pending" && !block.dismissed) {
      const text = block.text.trim();
      if (text) return { messageId: newest.id, text };
    }
    if (
      block.kind === "tool_question" &&
      block.status === "pending" &&
      Date.parse(block.expiresAt) > now
    ) {
      const text = block.question.message.trim();
      if (text) return { messageId: newest.id, text, expiresAt: block.expiresAt };
    }
  }
  return null;
}

/**
 * A run and its last change. A running run is read once per run rather than on every update, since
 * busy bots update often and rarely ask; returning to the screen reads it again.
 */
const runKey = (run: RunActivityRow) =>
  run.status === "running" ? `${run.runId}:running` : `${run.runId}:${run.status}:${run.updatedAt}`;
/** A run is read only when it could hold a decision: stopped for input, or running a tool. */
const mayDecide = (run: RunActivityRow) =>
  run.status === "waiting_input" || run.status === "running";

/** At most this many runs' answers are kept between screens. */
const KEPT_CHECKS = 200;

type Check =
  | { found: { messageId: string; text: string; expiresAt?: string } | null }
  | { failed: true };

/**
 * Each run's answer, by the run and its last change, shared by Chats and Activity so a run is read
 * once per change rather than once per screen.
 */
const checks = new Map<string, Check>();
const reading = new Set<string>();
const checkListeners = new Set<() => void>();
let checksVersion = 0;

function subscribeChecks(listener: () => void): () => void {
  checkListeners.add(listener);
  return () => {
    checkListeners.delete(listener);
  };
}

function checkRun(run: RunActivityRow, again = false): void {
  const key = runKey(run);
  if (reading.has(key) || (!again && checks.has(key))) return;
  reading.add(key);
  void bestEffort(
    "open decision",
    rpc("threads/messages", run.groupId ? { groupId: run.groupId } : { botId: run.botId }),
  ).then((page) => {
    reading.delete(key);
    checks.delete(key);
    checks.set(key, page ? { found: openDecision(run, page.messages) } : { failed: true });
    while (checks.size > KEPT_CHECKS) checks.delete(checks.keys().next().value as string);
    checksVersion += 1;
    for (const listener of checkListeners) listener();
  });
}

/** What the check found for the runs on screen. */
export type DecisionCheck = {
  decisions: OpenDecision[];
  /** Runs read and found to have no decision, or one. */
  settled: ReadonlySet<string>;
  /** Runs whose chat could not be read; they are read again when the screen returns. */
  unreadable: ReadonlySet<string>;
  /** Some run on screen has not been read since it last changed. */
  checking: boolean;
};

/**
 * The decisions waiting on the person among `runs`, checked against each chat's newest messages.
 * Only runs on screen count, so a Space switch never shows the last Space's cards. Each run is read
 * again when it changes, and when the screen comes back into view.
 */
export function useOpenDecisions(runs: readonly RunActivityRow[]): DecisionCheck {
  useSyncExternalStore(subscribeChecks, () => checksVersion);
  const candidates = runs.filter(mayDecide);
  const key = candidates.map(runKey).join("|");
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  useEffect(() => {
    for (const run of candidates) checkRun(run);
    // `key` names the runs and their last change, so a run is read again only when it moves.
  }, [key]);
  // A question can be answered elsewhere without its run changing, so a return re-reads.
  useFocusEffect(
    useCallback(() => {
      for (const run of candidatesRef.current) checkRun(run, true);
    }, []),
  );
  const decisions: OpenDecision[] = [];
  const settled = new Set<string>();
  const unreadable = new Set<string>();
  let checking = false;
  for (const run of candidates) {
    const check = checks.get(runKey(run));
    if (!check) checking = true;
    else if ("failed" in check) unreadable.add(run.runId);
    else {
      settled.add(run.runId);
      // A tool's question stops counting once its time to answer runs out.
      const { found } = check;
      if (found && (!found.expiresAt || Date.parse(found.expiresAt) > Date.now())) {
        decisions.push({ run, messageId: found.messageId, text: found.text });
      }
    }
  }
  return { decisions, settled, unreadable, checking };
}

type InboxChat = { id: string; snoozedUntil?: string | null };

/**
 * The open decisions in the chats the inbox lists and that are awake, when `enabled`. Null until
 * the Space's activity has loaded, so nothing is claimed before the runs are known.
 */
export function useInboxDecisions({
  enabled,
  loaded,
  active,
  bots,
  groups,
  now,
}: {
  enabled: boolean;
  loaded: boolean;
  active: readonly RunActivityRow[];
  bots: readonly InboxChat[];
  groups: readonly InboxChat[];
  /** The snooze clock, so a chat whose snooze ends is checked again. */
  now: number;
}): DecisionCheck | null {
  const runs = useMemo(() => {
    if (!enabled) return [];
    const listed = (run: RunActivityRow) => {
      const chat = run.groupId
        ? groups.find((group) => group.id === run.groupId)
        : bots.find((bot) => bot.id === run.botId);
      return chat !== undefined && !chatSnoozed(chat, now);
    };
    return active.filter((run) => mayDecide(run) && listed(run));
  }, [enabled, active, bots, groups, now]);
  const check = useOpenDecisions(runs);
  return enabled && loaded ? check : null;
}

/** The chats with an open decision ("bot:" or "group:" and the id), or null while incomplete. */
export function decisionChatIds(check: DecisionCheck | null): ReadonlySet<string> | null {
  return check && !check.checking
    ? new Set(
        check.decisions.map((decision) =>
          decision.run.groupId ? `group:${decision.run.groupId}` : `bot:${decision.run.botId}`,
        ),
      )
    : null;
}

/**
 * A row's jump-pill signal with "needs attention" meaning what Needs you means: a bot with an open
 * decision, in a bot or group chat. Before the check is complete, the row keeps its own signal.
 */
export function withDecisionAttention(
  item: InboxItem,
  signal: InboxSignal,
  chatIds: ReadonlySet<string> | null,
): InboxSignal {
  if (!chatIds) return signal;
  if (item.type === "bot")
    return { ...signal, attention: chatIds.has(`bot:${item.bot.id}`) ? 1 : 0 };
  if (item.type === "group") {
    return { ...signal, attention: chatIds.has(`group:${item.group.id}`) ? 1 : 0 };
  }
  if (item.type === "pinned") {
    const attention = item.chats.filter((chat) =>
      chatIds.has(chat.kind === "bot" ? `bot:${chat.bot.id}` : `group:${chat.group.id}`),
    ).length;
    return { ...signal, attention };
  }
  return signal;
}

/**
 * What the top of Chats shows: "Needs you" while a decision is open, or, once every chat was read
 * and none has one, the field to give a bot its next task. Neither before the check is complete.
 */
export function inboxTopState(
  check: DecisionCheck | null,
  { shown, canGiveTask }: { shown: boolean; canGiveTask: boolean },
): { showNeedsYou: boolean; showGiveTask: boolean } {
  const showNeedsYou = shown && (check?.decisions.length ?? 0) > 0;
  const showGiveTask =
    shown &&
    canGiveTask &&
    check !== null &&
    !check.checking &&
    check.unreadable.size === 0 &&
    check.decisions.length === 0;
  return { showNeedsYou, showGiveTask };
}

/** Every row's jump-pill signal, with attention following the open decisions. */
export function decisionSignals(
  items: readonly InboxItem[],
  chatIds: ReadonlySet<string> | null,
): InboxSignal[] {
  return items.map((item) => withDecisionAttention(item, inboxSignal(item), chatIds));
}
