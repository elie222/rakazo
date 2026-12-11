import type { VoiceConversationEvent } from "@rakazo/contracts";
import { parseMessagingCommand } from "../messaging/messaging-commands.js";

type VoiceTranscriptEntry = {
  role: "user" | "bot";
  text: string;
  startMs: number;
  endMs: number;
};

/** Display groups only: transcript gaps do not prove a completed conversational turn. */
export class VoiceTranscript {
  private seen = new Set<string>();
  private rows: VoiceTranscriptEntry[] = [];
  private pending: { text: string; endMs: number; group: number }[] = [];
  private through = -1;
  private chars = 0;
  append(event: Extract<VoiceConversationEvent, { type: "transcript" }>): boolean {
    if (this.seen.has(event.id)) return false;
    if (this.seen.size >= 20000 || this.chars + event.text.length > 200000)
      throw new Error("The call transcript reached its limit. Start a new call.");
    this.seen.add(event.id);
    this.chars += event.text.length;
    const row = this.rows.at(-1);
    if (
      row &&
      row.role === event.role &&
      event.startMs >= row.endMs &&
      event.startMs - row.endMs < 1500
    ) {
      row.text += event.text;
      row.endMs = event.endMs;
    } else
      this.rows.push({
        role: event.role,
        text: event.text,
        startMs: event.startMs,
        endMs: event.endMs,
      });
    if (event.role === "user" && event.endMs > this.through)
      this.pending.push({ text: event.text, endMs: event.endMs, group: this.rows.length - 1 });
    return true;
  }
  entries(): VoiceTranscriptEntry[] {
    return this.rows.map((row) => ({ ...row }));
  }
  takeRequest(offsetMs: number): string {
    if (offsetMs < this.through) return "";
    this.through = offsetMs;
    const ready = this.pending.filter((row) => row.endMs <= offsetMs);
    const latest = ready
      .filter((row) => row.group === ready.at(-1)?.group)
      .map((row) => row.text)
      .join("")
      .trim();
    const text = ready
      .map((row) => row.text)
      .join("")
      .trim();
    this.pending = this.pending.filter((row) => row.endMs > offsetMs);
    return parseMessagingCommand(latest) === "stop" ? latest : text;
  }
}
