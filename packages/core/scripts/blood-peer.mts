import { readFileSync } from "node:fs";
import {
  foldPeerReplies,
  peerConversations,
  peerExchangeLines,
} from "../src/threads/thread-cards.ts";

// Input comes from the app's authenticated thread reads. This process has no network access.
function project() {
  const { peer, pages } = JSON.parse(readFileSync(0, "utf8"));
  const messages = pages
    .reverse()
    .flat()
    .map((message: { createdAt?: string }) => ({ ...message, createdAt: message.createdAt ?? "" }));
  if (peer) {
    const conversation = peerConversations(messages).find((entry) => entry.peerBotId === peer);
    return { messages: conversation?.messages ?? [] };
  }
  const transcript = foldPeerReplies(messages, { includePeerReceipts: true });
  const { lines, lineOf } = peerExchangeLines(transcript);
  return {
    lines: Object.fromEntries(lines),
    hidden: [
      ...transcript.mergedInto.keys(),
      ...transcript.markerOf.keys(),
      ...[...lineOf].filter(([id, line]) => id !== line).map(([id]) => id),
    ],
  };
}
try {
  process.stdout.write(JSON.stringify(project()));
} catch {
  process.stdout.write("null");
}
