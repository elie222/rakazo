import { createHash } from "node:crypto";
import type { AgentInputImage, AgentRunRequest, AgentSteeringMessage } from "@rakazo/adapter-kit";
import { midTaskMessageFromPrompt } from "../../runs/assembly/run-replies.prompt.js";
import { withoutSteeringMessages } from "../pi/pi-runtime-history.js";
import { withInitialSteering } from "../runtime.prompt.js";
import type { AgentSession } from "./acp-sessions.js";
import {
  conversationClose,
  conversationOpen,
  historyLine,
  imageList,
  imageSource,
  OWN_SPEAKER,
  PERSON_SPEAKER,
} from "./acp-turn.prompt.js";

type Block = Record<string, unknown>;

/** How much of the chat a new session is given, newest first, in characters. */
const SEED_CHARS = 32_000;

function speakerOf(item: AgentRunRequest["history"][number]): string {
  const own = item.role === "assistant" && !item.speaker;
  return item.speaker ?? (own ? OWN_SPEAKER : item.role === "system" ? "Note" : PERSON_SPEAKER);
}

/**
 * The images of a message the session has not been sent yet, recorded as sent from now on. Known
 * by their bytes, so one that loads later is sent whatever its place among the message's images.
 */
function unsentImages(
  session: AgentSession,
  id: string,
  images: readonly AgentInputImage[],
): AgentInputImage[] {
  const sent = session.imaged.get(id) ?? new Map<string, number>();
  // The same photo attached twice is two images, so copies are counted.
  const seen = new Map<string, number>();
  const unsent = images.filter((image) => {
    const hash = createHash("sha256").update(image.data).digest("hex");
    const copy = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, copy);
    if (copy <= (sent.get(hash) ?? 0)) return false;
    sent.set(hash, copy);
    return true;
  });
  if (sent.size) session.imaged.set(id, sent);
  return unsent;
}

/**
 * The turn's request with its claimed steering moved from the history into the message. Only the
 * person's own messages go in as theirs; anyone else's is framed by origin.
 */
function withClaimedSteering(
  request: AgentRunRequest,
  steering: AgentSteeringMessage[],
): AgentRunRequest {
  if (steering.length === 0) return request;
  return {
    ...request,
    history: withoutSteeringMessages(request.history, steering),
    prompt: withInitialSteering(
      request.prompt,
      steering.map((item) =>
        item.origin === "user" ? item.text : midTaskMessageFromPrompt(item.text, item.origin),
      ),
    ),
    currentTurnImages: [
      ...(request.currentTurnImages ?? []),
      ...steering.flatMap((item) => item.images ?? []),
    ],
  };
}

/** Claimed steering went out in the message, so the session does not see it again as history. */
function markSteeringSent(
  session: AgentSession,
  steering: AgentSteeringMessage[],
  withImages: boolean,
): void {
  for (const item of steering) {
    session.seen.add(item.messageId);
    if (withImages) unsentImages(session, item.messageId, item.images ?? []);
  }
}

export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export async function prepareTurn(
  request: AgentRunRequest,
  session: AgentSession,
  fresh: boolean,
  includeOwn: boolean,
  withImages: boolean,
) {
  // A bare command must stand alone. Leave steering and unread messages for the next answer.
  if (request.compactSession) {
    if (request.sourceMessageId) {
      session.compactCommands ??= new Set();
      session.compactCommands.add(request.sourceMessageId);
    }
    return { blocks: [{ type: "text", text: "/compact" }], leftOut: 0 };
  }
  const steering = request.claimSteering ? await request.claimSteering([]) : [];
  const turn = turnText(
    withClaimedSteering(request, steering),
    session,
    fresh,
    includeOwn,
    withImages,
  );
  markSteeringSent(session, steering, withImages);
  return turn;
}

/**
 * This turn's message: the chat the session has not seen, then the new message. A new session
 * gets the newest part of the chat that fits; a continued one only what others wrote since.
 */
function turnText(
  request: AgentRunRequest,
  session: AgentSession,
  fresh: boolean,
  includeOwn: boolean,
  withImages: boolean,
): { blocks: Block[]; leftOut: number } {
  const lines: Array<{ line: string; images: readonly AgentInputImage[]; id?: string }> = [];
  const late: Array<{ line: string; images: readonly AgentInputImage[] }> = [];
  // A continued session has seen the chat from its oldest remembered message on. A message before
  // that one is older than anything it was shown, not new: a narrower history (a routine's, which
  // leaves some messages out) reaches further back in the same number of messages.
  const firstSeen = fresh
    ? -1
    : request.history.findIndex(
        (item) => item.id && item.id !== request.sourceMessageId && session.seen.has(item.id),
      );
  // A standalone command does not establish how far back the session has read.
  if (session.compactCommands) {
    for (const id of session.compactCommands) session.seen.add(id);
    session.compactCommands = undefined;
  }
  for (const [index, item] of request.history.entries()) {
    const content = item.content.trim();
    // The new message itself goes last, as the prompt.
    if (!content || (item.id && item.id === request.sourceMessageId)) continue;
    const own = item.role === "assistant" && !item.speaker;
    if (item.id) {
      if (index < firstSeen) continue;
      if (session.seen.has(item.id)) {
        // An image that could not be read when the session first saw its message comes now.
        const unsent = withImages ? unsentImages(session, item.id, item.images ?? []) : [];
        if (unsent.length) {
          late.push({ line: historyLine(speakerOf(item), content), images: unsent });
        }
        continue;
      }
      session.seen.add(item.id);
      // The session wrote this reply itself, unless a turn running beside it did.
      if (own && !fresh && (!includeOwn || session.replies.has(contentHash(content)))) {
        // Its images (a screenshot of its own step) were the session's tool results already.
        unsentImages(session, item.id, item.images ?? []);
        continue;
      }
    } else {
      const hash = contentHash(content);
      if (session.context.has(hash)) continue;
      session.context.add(hash);
    }
    lines.push({
      line: historyLine(speakerOf(item), content),
      images: item.images ?? [],
      id: item.id,
    });
  }
  if (request.sourceMessageId) session.seen.add(request.sourceMessageId);
  // As with ids: only summaries and recall still in this turn's history can come up again.
  const inContext = new Set(
    request.history.filter((item) => !item.id).map((item) => contentHash(item.content.trim())),
  );
  for (const hash of session.context) if (!inContext.has(hash)) session.context.delete(hash);
  // Only ids still in the chat's history window can come up again, so the rest are let go.
  const inWindow = new Set(request.history.map((item) => item.id).filter(Boolean));
  for (const id of session.seen) {
    if (!inWindow.has(id) && id !== request.sourceMessageId) session.seen.delete(id);
  }
  for (const id of session.imaged.keys()) {
    if (!inWindow.has(id) && id !== request.sourceMessageId) session.imaged.delete(id);
  }
  let kept = lines;
  if (fresh) {
    // The newest messages that fit; the newest one is kept, shortened, even when it alone does not.
    let size = 0;
    const start = lines.findLastIndex(({ line }) => {
      size += line.length;
      return size > SEED_CHARS;
    });
    kept =
      start >= 0 && start === lines.length - 1
        ? [{ ...lines[start]!, line: `…${lines[start]!.line.slice(-SEED_CHARS)}` }]
        : lines.slice(start + 1);
  }
  // Only images actually sent count as sent: an entry cut from a new session's history sends its
  // image later, once it is the session's.
  if (withImages) {
    for (const { id, images } of kept) if (id) unsentImages(session, id, images);
  }
  // A run that resumes after a pause repeats its message; photos the session already has stay out.
  const newImages = request.sourceMessageId
    ? withImages
      ? unsentImages(session, request.sourceMessageId, request.currentTurnImages ?? [])
      : (request.currentTurnImages ?? [])
    : (request.currentTurnImages ?? []);
  const message = request.promptSpeaker
    ? historyLine(request.promptSpeaker, request.prompt)
    : request.prompt;
  // Each image right after the message it came with, so the model can tell them apart.
  const blocks: Block[] = [];
  let leftOut = 0;
  const text = (value: string) => {
    const last = blocks.at(-1);
    if (last?.type === "text") last.text = `${String(last.text)}\n\n${value}`;
    else blocks.push({ type: "text", text: value });
  };
  const sources: string[] = [];
  const attach = (images: readonly AgentInputImage[], line?: string) => {
    if (!withImages) {
      leftOut += images.length;
      return;
    }
    for (const image of images) {
      sources.push(imageSource(line));
      blocks.push({
        type: "image",
        mimeType: image.mimeType,
        data: Buffer.from(image.data).toString("base64"),
      });
    }
  };
  if (kept.length) {
    text(conversationOpen(fresh));
    for (const { line, images } of kept) {
      text(line);
      attach(images, line);
    }
    text(conversationClose(fresh));
  }
  for (const { line, images } of late) attach(images, line);
  text(message);
  attach(newImages);
  // An image from an earlier message is named, since a CLI may show images apart from the text and
  // the model would take it for the new message's.
  const newImage = imageSource(undefined);
  if (sources.some((source) => source !== newImage)) text(imageList(sources));
  return { blocks, leftOut };
}
