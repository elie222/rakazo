import type { ImageMark, ImageMarkPoint, RpcInput } from "@rakazo/contracts";
import {
  extendImageMark,
  finishedImageMark,
  IMAGE_MARKS_MAX,
  imageMarkupMessage,
} from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { useCallback, useEffect, useRef, useState } from "react";

/** The picture being marked up and where it is shown. */
export type ImageMarkupSource = {
  target: { botId: string } | { groupId: string };
  artifactId: string;
  /** The chat the picture is shown in. */
  threadId?: string;
  /** The message the picture is shown in. */
  messageId?: string;
};

/**
 * The marks drawn over a chat picture, each with a note, and the send that posts the picture and
 * a marked copy with the notes numbered to match. Web and mobile keep only their own pointer
 * handling and drawing.
 */
export function useImageMarkup(source: ImageMarkupSource) {
  const [tool, setTool] = useState<ImageMark["kind"]>("stroke");
  const [marks, setMarks] = useState<ImageMark[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [drawing, setDrawing] = useState<ImageMark | null>(null);
  // The mark being drawn, read between renders.
  const current = useRef<ImageMark | null>(null);
  // Kept until the marks change, so sending again after a failure reuses the copy already made.
  const markedNonce = useRef<string | null>(null);
  // Kept until the marks or a note change, so a send whose answer was lost is not posted twice.
  const sendNonce = useRef<string | null>(null);
  // Leaving the editor while the copy is made drops the request, which is not posted unseen.
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  /** Makes the next send a new message, for a change the marks and notes do not hold. */
  const renew = useCallback(() => {
    sendNonce.current = null;
  }, []);
  const add = (mark: ImageMark) => {
    markedNonce.current = null;
    sendNonce.current = null;
    setMarks((now) => [...now, mark]);
    setNotes((now) => [...now, ""]);
  };
  return {
    tool,
    setTool,
    marks,
    notes,
    /** The marks to draw, with the one under the pointer last. */
    shown: drawing ? [...marks, drawing] : marks,
    full: marks.length >= IMAGE_MARKS_MAX,
    /** The message a send posts; empty until a note is written. */
    message: imageMarkupMessage(notes),
    add,
    renew,
    start(at: ImageMarkPoint) {
      current.current =
        tool === "pin"
          ? { kind: "pin", at }
          : tool === "box"
            ? { kind: "box", from: at, to: at }
            : { kind: "stroke", points: [at] };
      setDrawing(current.current);
    },
    extend(at: ImageMarkPoint) {
      if (!current.current) return;
      current.current = extendImageMark(current.current, at);
      setDrawing(current.current);
    },
    /** Ends the mark being drawn; true when it was kept, which a cancelled or tiny one is not. */
    finish(keep: boolean) {
      const mark = keep && current.current && finishedImageMark(current.current);
      current.current = null;
      setDrawing(null);
      if (mark) add(mark);
      return Boolean(mark);
    },
    undo() {
      markedNonce.current = null;
      sendNonce.current = null;
      setMarks((now) => now.slice(0, -1));
      setNotes((now) => now.slice(0, -1));
    },
    setNote(index: number, value: string) {
      sendNonce.current = null;
      setNotes((now) => now.map((note, at) => (at === index ? value : note)));
    },
    /** The nonce a send goes out with, the same one until the marks or a note change. */
    sendNonce() {
      sendNonce.current ??= newClientId();
      return sendNonce.current;
    },
    /** Makes the marked copy, then posts it with the picture and the notes, ending in `detail`. */
    async send(
      clientNonce: string,
      request: {
        markUp: (input: RpcInput<"artifacts/markUp">) => Promise<{ id: string }>;
        send: (input: RpcInput<"threads/send">) => Promise<unknown>;
        remove: (input: RpcInput<"artifacts/remove">) => Promise<unknown>;
      },
      detail = "",
      imageHandling: RpcInput<"threads/send">["imageHandling"] = "confirm",
    ) {
      markedNonce.current ??= newClientId();
      const message = `${imageMarkupMessage(notes)}${detail}`;
      // As a composer send: a bot that has since switched between shared and private chats refuses it.
      const shown = {
        ...source.target,
        ...("botId" in source.target && source.threadId
          ? { expectedThreadId: source.threadId }
          : {}),
      };
      const marked = await request.markUp({
        ...shown,
        artifactId: source.artifactId,
        marks,
        clientNonce: `${markedNonce.current}:marked`,
      });
      if (!open.current) {
        // Nothing was posted, so the copy made for it is not left in Files.
        markedNonce.current = null;
        await bestEffort("remove an unsent marked copy", request.remove({ artifactId: marked.id }));
        return;
      }
      await request.send({
        ...shown,
        artifactIds: [source.artifactId, marked.id],
        // A note is the person's words for the edit, so an @name in it must not wake a group member.
        text: "groupId" in source.target ? message.replaceAll("@", "@\u200b") : message,
        imageHandling,
        clientNonce,
        // A reply to the picture's message, so a group sends it to the bot that made the picture. A
        // reply still being written is no stored message to reply to.
        ...(source.messageId && !source.messageId.startsWith("progress:")
          ? { replyToMessageId: source.messageId }
          : {}),
      });
    },
  };
}
