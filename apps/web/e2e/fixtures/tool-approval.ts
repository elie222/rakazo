import type { MessageBlock } from "@rakazo/contracts";

export const toolApproval: MessageBlock = {
  kind: "tool_question",
  question: {
    source: "Gmail",
    requestedBy: "Google",
    message:
      'Allow access to **2 external messages**: **"Project timeline"**, **"Team lunch"**. Continue?',
    fields: [
      {
        name: "approval_choice",
        type: "choice",
        required: true,
        label: "Allow this tool to read these messages?",
        options: [
          { value: "ALLOW_ONCE", label: "Allow once" },
          { value: "ALLOW_RESOURCE_ALWAYS", label: "Always allow these messages" },
          { value: "ALLOW_TOOL_ALWAYS", label: "Always allow this tool" },
          { value: "DENY_ONCE", label: "Don't allow" },
        ],
      },
    ],
  },
  status: "pending",
  expiresAt: "2026-10-26T09:10:00.000Z",
  publicKey: "gallery-key",
};
