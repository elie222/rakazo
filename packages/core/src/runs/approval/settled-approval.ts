import { CARD_TITLE_ESCAPED_CHARACTERS, isApprovalAskBlock } from "../action-approval.js";

const CARD_TITLE_ESCAPE_RE = new RegExp(`\\\\(${CARD_TITLE_ESCAPED_CHARACTERS})`, "g");

/** Plain-text title for a settled approval row: decodes Markdown escapes and drops prompt framing. */
export function settledApprovalTitle(text: string): string {
  return text
    .replace(CARD_TITLE_ESCAPE_RE, "$1")
    .trim()
    .replace(/^Allow\s+/i, "")
    .replace(/\?$/, "");
}

/** Whether an approval card collapses into a quiet single-line row once answered. */
export function isSettledApprovalBlock(
  block: {
    kind: string;
    approvalEffectId?: string;
    actions?: Array<{ id: string; label: string }>;
    status?: string;
    outgoingDraft?: unknown;
    routineUpdate?: unknown;
    receipt?: unknown;
    instructionUpdate?: unknown;
    settingsUpdate?: unknown;
  },
  answered = block.status === "answered",
): boolean {
  return (
    answered &&
    isApprovalAskBlock(block) &&
    !block.outgoingDraft &&
    !block.routineUpdate &&
    !block.receipt &&
    !block.instructionUpdate &&
    !block.settingsUpdate
  );
}

/** Whether a settled approval ended in an accepted (non-denied, non-cancelled, non-expired) outcome. */
export function isApprovalAccepted(
  block: {
    expired?: boolean;
    actions?: Array<{ id: string; outcome?: string }>;
  },
  answer: string | undefined,
): boolean {
  return (
    !block.expired &&
    answer !== "deny" &&
    block.actions?.find((action) => action.id === answer)?.outcome !== "cancelled"
  );
}

// Keep a readable subject and body in the plain-text fallback for older clients.
export function emailApprovalContent(detail: string, expanded: boolean) {
  const separator = detail.indexOf("\n\n");
  const subject = separator < 0 ? "" : detail.slice(0, separator);
  const body = separator < 0 ? detail : detail.slice(separator + 2);
  const preview = body
    .split("\n", 9)
    .slice(0, 8)
    .join("\n")
    .slice(0, 600)
    .replace(/[\uD800-\uDBFF]$/, "");
  const long = preview.length < body.length;
  return { subject, body: long && !expanded ? preview.trimEnd() + "…" : body, long };
}
