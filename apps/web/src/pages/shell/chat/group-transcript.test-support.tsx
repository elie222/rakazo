import { LinkFaviconsContext } from "@rakazo/chat-ui/web";
import type { ThreadMessage } from "@rakazo/contracts";
import { foldPeerReplies } from "@rakazo/core";
import type { ComponentProps, RefObject } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, vi } from "vitest";
import { rpc } from "../../../lib/query/rpc";
import { SearchClosedHandoffs } from "./handoff-search";
import { Transcript } from "./transcript";
import { resolveTranscriptMemberName } from "./transcript-member-name";

vi.mock("../../../lib/query/rpc", () => ({ rpc: {} }));

export const G1 = "bot-g1";
export const G2 = "bot-g2";
export const DELETED = "bot-deleted";

type Roster = {
  members: readonly { botId: string; name: string }[] | undefined;
  bots: readonly { id: string; name: string }[];
  archivedBots: readonly { id: string; name: string }[];
};

export let container: HTMLDivElement;
let root: Root;
export let scrollRef: RefObject<HTMLDivElement | null>;
let seq = 0;
export const loadIcon = vi.fn(async () => ({ icon: null }));

beforeEach(() => {
  seq = 0;
  loadIcon.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })) as unknown as typeof window.matchMedia;
  HTMLElement.prototype.scrollTo = vi.fn();
  HTMLElement.prototype.scrollIntoView = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  scrollRef = { current: container };
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

export function message(
  id: string,
  botId: string | undefined,
  blocks: ThreadMessage["blocks"],
  extra: Partial<ThreadMessage> = {},
): ThreadMessage {
  seq += 1;
  return {
    id,
    threadId: "thread",
    seq,
    role: "bot",
    ...(botId ? { botId } : {}),
    createdAt: "2026-11-11T12:00:00.000Z",
    blocks,
    ...extra,
  };
}

export function renderTranscript(
  messages: ThreadMessage[],
  roster: Roster,
  followRequest = 0,
  searchable: boolean | "browser" = true,
) {
  const memberName = (botId: string | undefined, savedName?: string) =>
    resolveTranscriptMemberName({ botId, savedName, ...roster });
  const peerBot: ComponentProps<typeof Transcript>["peerBot"] = (botId) => {
    const bot = roster.bots.find((candidate) => candidate.id === botId);
    if (bot) return { name: bot.name, color: "blue" };
    const member = roster.members?.find((candidate) => candidate.botId === botId);
    return member ? { name: member.name, color: "blue" } : undefined;
  };
  const props: ComponentProps<typeof Transcript> = {
    scrollRef,
    scrollRequest: null,
    onScrollRequestHandled: vi.fn(),
    followRequest,
    callHoldsSpeaker: false,
    artifactTarget: roster.members ? { groupId: "group" } : { botId: G1 },
    meId: "viewer",
    transcript: foldPeerReplies(messages, { includePeerReceipts: true }),
    showToolActivity: false,
    olderCursor: null,
    unreadAfterSeq: null,
    loadingOlder: false,
    answerableAskIds: new Set<string>(),
    dismissableAskIds: new Set<string>(),
    running: false,
    workingBots: [],
    onLoadOlder: vi.fn(),
    onOpenBot: vi.fn(),
    onAnswer: vi.fn(),
    onReply: vi.fn(),
    onMarkUnread: vi.fn(),
    onQuote: vi.fn(),
    onReact: vi.fn(),
    onJumpToMessage: vi.fn(),
    onOpenPeerMessages: vi.fn(),
    memberName,
    peerBot,
    onRefresh: vi.fn(),
    onBotChanged: vi.fn(),
    onAddRoutine: vi.fn(),
    voiceReady: false,
    speakingMessageId: null,
    onSpeak: vi.fn(),
    onOpenComputer: vi.fn(),
    onReleaseComputer: vi.fn(),
    rpc,
  };
  act(() =>
    root.render(
      <LinkFaviconsContext value={{ load: loadIcon }}>
        <SearchClosedHandoffs value={searchable}>
          <Transcript {...props} />
        </SearchClosedHandoffs>
      </LinkFaviconsContext>,
    ),
  );
}

export function header(messageId: string): string | null {
  const row = container.querySelector(`[data-message-id="${messageId}"]`);
  const name = row?.querySelector(".font-semibold.tracking-tight");
  const text = name?.textContent?.replace(/\s+/g, " ").trim();
  return text || null;
}
