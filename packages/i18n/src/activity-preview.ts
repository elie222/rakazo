import type { RunActivityRow } from "@autobots/contracts";

// Keep the existing Lingui IDs when formatting the same messages on the Exact host.
const messages = {
  unknown: /* i18n */ {
    id: "ywaQqO",
    message: "Message from another agent",
  },
  fallbackName: /* i18n */ { id: "JukMlW", message: "Another agent" },
  update: /* i18n */ { id: "K4L7zE", message: "Update from {name}" },
  updateWithText: /* i18n */ {
    id: "73VCJ1",
    message: "Update from {name}: {text}",
  },
  request: /* i18n */ { id: "SFTQZK", message: "{name} asked" },
  requestWithText: /* i18n */ { id: "hQPzc7", message: "{name} asked: {text}" },
};

type PreviewMessage = { id: string; message: string };
type PreviewValues = { name?: string; text?: string };
type TranslatePreview = (message: PreviewMessage, values: PreviewValues) => string;

const englishPreview: TranslatePreview = ({ message }, values) =>
  message.replace(/\{(name|text)\}/g, (_, key: keyof PreviewValues) => values[key] ?? "");

/** The same preview feeds the run row and its text filter on every client. */
export function activityPreviewText(
  run: Pick<RunActivityRow, "trigger" | "promptSnippet" | "agentMessage">,
  translate = englishPreview,
): string {
  if (run.trigger !== "bot_message" || !run.agentMessage) return run.promptSnippet;
  if (run.agentMessage.kind === "unknown") return translate(messages.unknown, {});
  const name = run.agentMessage.fromBotName.trim() || translate(messages.fallbackName, {});
  const { text, kind } = run.agentMessage;
  if (kind === "update")
    return translate(text ? messages.updateWithText : messages.update, { name, text });
  return translate(text ? messages.requestWithText : messages.request, { name, text });
}
