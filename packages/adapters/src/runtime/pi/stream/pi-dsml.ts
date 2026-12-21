import type { AssistantMessageEvent } from "@earendil-works/pi-ai";
import { assistantText } from "../pi-runtime-errors.js";

export const DSML_ERROR = "Tool call validation failed: provider returned DSML in reply text";

const openings = ["<|DSML|calls>", "<|DSML|function_calls>", "<|DSML|tool_calls>"];

const fences = ["```", "~~~"];

class CallDetector {
  private prefix: string | undefined = "";
  private fence = "";

  read(delta: string) {
    for (const [index, fragment] of delta.split("\n").entries()) {
      if (index > 0) this.prefix = "";
      if (this.prefix === undefined) continue;
      const line: string = this.prefix + fragment.replace(/[ \t]/g, "").replaceAll("｜", "|");
      const marker = fences.find((tag) => line.startsWith(tag));
      if (marker) {
        if (!this.fence) this.fence = marker;
        else if (this.fence === marker) this.fence = "";
        this.prefix = undefined;
        continue;
      }
      if (!this.fence && openings.some((tag) => line.startsWith(tag))) return "call";
      this.prefix =
        fences.some((tag) => tag.startsWith(line)) ||
        (!this.fence && openings.some((tag) => tag.startsWith(line)))
          ? line
          : undefined;
    }
    return this.prefix?.startsWith("<") ? "pending" : "plain";
  }
}

// A provider can send its tool protocol as ordinary text. Hold only events that
// might start a call block, then let the runtime regenerate it through native tools.
export async function* rejectTextToolCalls(
  stream: AsyncIterable<AssistantMessageEvent>,
): AsyncGenerator<AssistantMessageEvent> {
  const held: AssistantMessageEvent[] = [];
  const detector = new CallDetector();
  let leaked = false;
  for await (const event of stream) {
    if (event.type === "done" || event.type === "error") {
      const message = event.type === "done" ? event.message : event.error;
      if (leaked || new CallDetector().read(assistantText(message)) === "call") {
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
      if (event.type === "text_delta") {
        const result = detector.read(event.delta);
        if (result === "call") {
          leaked = true;
          continue;
        }
        if (result === "pending") {
          held.push(event);
          continue;
        }
      } else if (
        event.type === "text_end" &&
        new CallDetector().read(assistantText(event.partial)) === "call"
      ) {
        leaked = true;
        continue;
      } else if (held.length) {
        held.push(event);
        continue;
      }
    }
    if (held.length) {
      yield* held;
      held.length = 0;
    }
    yield event;
  }
}
