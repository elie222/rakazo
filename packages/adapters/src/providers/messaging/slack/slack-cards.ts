import type { SlackAdapter } from "@chat-adapter/slack";
import type { MessagingOutboundAttachment } from "@rakazo/adapter-kit";
import { abortableDelay } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { PostableCard } from "chat";
import { asRecord, stringField } from "../../../messaging/messaging-platform-descriptor.js";

/** Most files Slack shares in one message. */
export const SLACK_CARD_FILES_MAX = 10;

/** Waits before each look for the message an upload made: Slack may share the files after it answers. */
const SHARED_LOOKUP_DELAYS_MS = [0, 500, 1_000, 2_000, 4_000];

type Block = { type: string } & Record<string, unknown>;
type Slack = Pick<SlackAdapter, "client" | "decodeThreadId" | "postMessage">;

export function slackPlatformError(error: unknown): string | undefined {
  const record = asRecord(error);
  if (record?.code !== "slack_webapi_platform_error") return undefined;
  return stringField(asRecord(record.data) ?? {}, "error");
}

/**
 * Posts files with a card's text and buttons in the one message that shares them, so a question
 * about the files arrives with them. Slack may share files without a message's buttons, so the
 * message is read back: when its buttons are missing, or it cannot be found, the card follows the
 * files as its own message and the buttons always arrive. Its handle is the message with buttons.
 */
export async function postSlackFilesCard(
  slack: Slack,
  token: string,
  threadId: string,
  card: PostableCard,
  files: readonly MessagingOutboundAttachment[],
  wait: (ms: number) => Promise<void> = abortableDelay,
): Promise<{ id: string }> {
  const { cardToBlockKit } = await import("@chat-adapter/slack");
  const { channel, threadTs } = slack.decodeThreadId(threadId);
  const upload = (blocks?: Block[]) =>
    slack.client.files.uploadV2({
      token,
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(blocks ? { blocks: blocks as never } : {}),
      file_uploads: files.map((file) => ({ file: Buffer.from(file.data), filename: file.name })),
    });
  const uploaded = await upload(cardToBlockKit(card.card) as Block[]).catch((error: unknown) => {
    if (slackPlatformError(error) !== "invalid_blocks") throw error;
    return upload().then(() => undefined);
  });
  const fileId = uploaded && uploadedFileIds(uploaded)[0];
  if (fileId) {
    const shared = await bestEffort(
      "find the Slack message that shared a request's files",
      sharedMessage(slack, token, fileId, channel, threadTs, wait),
    );
    if (shared?.buttons) return { id: shared.ts };
  }
  const sent = await slack.postMessage(threadId, card);
  return { id: sent.id };
}

/** The message that shared a just-uploaded file in this conversation, once Slack has posted it. */
async function sharedMessage(
  slack: Slack,
  token: string,
  fileId: string,
  channel: string,
  threadTs: string,
  wait: (ms: number) => Promise<void>,
): Promise<{ ts: string; buttons: boolean } | undefined> {
  for (const delay of SHARED_LOOKUP_DELAYS_MS) {
    if (delay) await wait(delay);
    const info = await slack.client.files.info({ token, file: fileId });
    const shares = asRecord(info.file?.shares);
    const inChannel = [asRecord(shares?.public), asRecord(shares?.private)].flatMap((scope) => {
      const entries = scope?.[channel];
      return Array.isArray(entries) ? entries.map((entry) => asRecord(entry) ?? {}) : [];
    });
    const ts = inChannel
      .filter((entry) => (stringField(entry, "thread_ts") ?? "") === threadTs)
      .map((entry) => stringField(entry, "ts"))
      .find(Boolean);
    if (!ts) continue;
    const range = { token, channel, oldest: ts, latest: ts, inclusive: true };
    // A thread's replies come after its parent, which Slack always lists first.
    const found = threadTs
      ? await slack.client.conversations.replies({ ...range, ts: threadTs, limit: 2 })
      : await slack.client.conversations.history({ ...range, limit: 1 });
    const message = found.messages?.find((entry) => entry.ts === ts);
    const buttons = message?.blocks?.some((block) => block.type === "actions") ?? false;
    return message ? { ts, buttons } : undefined;
  }
  return undefined;
}

/** The ids of the files an upload made, as `files.uploadV2` nests them. */
function uploadedFileIds(result: unknown): string[] {
  const uploads = asRecord(result)?.files;
  return (Array.isArray(uploads) ? uploads : []).flatMap((upload) => {
    const files = asRecord(upload)?.files;
    return (Array.isArray(files) ? files : []).flatMap(
      (file) => stringField(asRecord(file) ?? {}, "id") ?? [],
    );
  });
}
