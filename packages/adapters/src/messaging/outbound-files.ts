import { BUTTONS_ROW_SUFFIX } from "./chat-buttons.js";

/**
 * The artifact a reply's file row sends, from the end of its key: `msg:<message>:file:<artifact>`
 * in a 1:1 chat, `<reply key>:file:<artifact>` in a team-chat thread.
 */
export function fileArtifactId(idempotencyKey: string): string | null {
  return (
    /^(?:msg|external-message|team-chat-run):[^:]+:file:([^:]+)$/.exec(idempotencyKey)?.[1] ?? null
  );
}

/** The key of a request's buttons row that also posts these files in its message. */
export function cardFilesKey(requestKey: string, artifactIds: readonly string[]): string {
  return `${requestKey}:files:${artifactIds.join(",")}${BUTTONS_ROW_SUFFIX}`;
}

/** The files a buttons row posts in its message, from its key; none for any other row. */
export function cardFileIds(idempotencyKey: string): string[] {
  return /:files:([^:]+):buttons$/.exec(idempotencyKey)?.[1]?.split(",") ?? [];
}

export function escapeAttachmentName(name: string): string {
  // Slack rewrites bare @mentions before rendering Markdown.
  return name
    .replace(/[\r\n]+/g, " ")
    .replace(/[\\`*_~[\]()|:!<>&]/g, "\\$&")
    .replace(/@/g, "&#64;");
}
