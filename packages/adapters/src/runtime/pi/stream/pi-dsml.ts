import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { markdownFencedLines } from "@rakazo/core/message-quote";
import { assistantText } from "../pi-runtime-errors.js";

export const DSML_ERROR = "Tool call validation failed: provider returned DSML in reply text";

const openings = ["<|DSML|calls>", "<|DSML|function_calls>", "<|DSML|tool_calls>"];

class CallDetector {
  private prefix = "";
  private source = "";
  private line = 1;
  private lineStart = 0;
  /** Tag lines that a Markdown parse has not yet shown to be fenced examples. */
  private unchecked: Array<{ line: number; start: number }> = [];
  private parsedLength = 0;
  /** Where the first line with an unfenced tag starts, once a read returns "call". */
  callStart = 0;

  get length() {
    return this.source.length;
  }

  read(delta: string) {
    let offset = this.source.length;
    this.source += delta;
    for (const [index, fragment] of delta.split("\n").entries()) {
      if (index > 0) {
        this.line++;
        this.prefix = "";
        this.lineStart = offset;
      }
      offset += fragment.length + 1;
      if (!this.prefix && !fragment.includes("<")) continue;
      const text = this.prefix + fragment.replace(/[ \t]/g, "").replaceAll("｜", "|");
      if (openings.some((tag) => text.includes(tag)) && this.unchecked.at(-1)?.line !== this.line)
        this.unchecked.push({ line: this.line, start: this.lineStart });
      const tail = text.slice(text.lastIndexOf("<"));
      this.prefix = openings.some((tag) => tag.startsWith(tail)) ? tail : "";
    }
    // Whether a line is fenced depends only on the lines before it, so a later parse decides
    // the same way. Parsing again only after the reply grows by half keeps the total work linear.
    if (this.source.length >= this.parsedLength * 1.5) return this.settle();
    return this.prefix || this.unchecked.length ? "pending" : "plain";
  }

  /** Decides every tag line read so far. */
  settle() {
    if (this.unchecked.length) {
      const fenced = markdownFencedLines(this.source);
      this.parsedLength = this.source.length;
      const leak = this.unchecked.find(({ line }) => !fenced.has(line));
      if (leak) {
        this.callStart = leak.start;
        return "call";
      }
      this.unchecked = [];
    }
    return this.prefix ? "pending" : "plain";
  }
}

// A provider can send its tool protocol as ordinary text. Hold only events that
// might start a call block, then let the runtime regenerate it through native tools.
export async function* rejectTextToolCalls(
  stream: AsyncIterable<AssistantMessageEvent>,
): AsyncGenerator<AssistantMessageEvent> {
  const held: Array<{ event: AssistantMessageEvent; end: number }> = [];
  const detector = new CallDetector();
  // Text held for a later parse still streams if it ends before the leaked line.
  function* releaseBeforeCall() {
    for (const { event, end } of held) {
      if (end > detector.callStart) break;
      yield forward(event);
    }
    held.length = 0;
  }
  // Providers reuse one live partial, which can already hold later text, so forwarded partials
  // carry only the text that passed the detector.
  const accepted: string[] = [];
  function forward(event: AssistantMessageEvent): AssistantMessageEvent {
    if (event.type === "text_delta")
      accepted[event.contentIndex] = (accepted[event.contentIndex] ?? "") + event.delta;
    if (!("partial" in event)) return event;
    const ahead = event.partial.content.some(
      (part, index) => part.type === "text" && part.text !== (accepted[index] ?? ""),
    );
    if (!ahead) return event;
    const content = event.partial.content.map((part, index) =>
      part.type === "text" ? { ...part, text: accepted[index] ?? "" } : part,
    );
    return { ...event, partial: { ...event.partial, content } };
  }
  let leaked = false;
  for await (const event of stream) {
    if (event.type === "done" || event.type === "error") {
      const message = event.type === "done" ? event.message : event.error;
      // The terminal message may carry no text, so decide what the stream still holds.
      if (
        leaked ||
        detector.settle() === "call" ||
        new CallDetector().read(assistantText(message)) === "call"
      ) {
        const aborted = message.stopReason === "aborted";
        const reason = aborted ? "aborted" : "error";
        yield {
          type: "error",
          reason,
          error: {
            ...message,
            content: [],
            stopReason: reason,
            errorMessage: aborted ? "Model request was aborted" : DSML_ERROR,
          },
        };
        return;
      }
    } else {
      if (leaked) continue;
      if (event.type === "text_delta" || event.type === "text_end") {
        const result = event.type === "text_delta" ? detector.read(event.delta) : detector.settle();
        if (result === "call") {
          yield* releaseBeforeCall();
          leaked = true;
          continue;
        }
        if (
          event.type === "text_end" &&
          new CallDetector().read(assistantText(event.partial)) === "call"
        ) {
          leaked = true;
          continue;
        }
        if (result === "pending") {
          held.push({ event, end: detector.length });
          continue;
        }
      } else if (held.length) {
        held.push({ event, end: detector.length });
        continue;
      }
    }
    for (const { event: release } of held) yield forward(release);
    held.length = 0;
    yield forward(event);
  }
}
