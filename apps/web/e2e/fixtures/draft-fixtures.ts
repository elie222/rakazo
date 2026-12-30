import type { MessageBlock } from "@rakazo/contracts";

export const emailDraftAsk: MessageBlock = {
  kind: "ask",
  text: "Gmail",
  approvalEffectId: "draft-effect",
  status: "pending",
  actions: [
    { id: "allow", label: "Send" },
    { id: "deny", label: "Discard" },
  ],
  outgoingDraft: {
    source: "Gmail",
    keys: { to: "recipient_email", cc: "cc", subject: "subject", body: "body" },
    values: {
      kind: "email",
      to: "sam@example.test",
      cc: "alex@example.test",
      subject: "Friday handoff",
      body: "Hi Sam,\n\nThe report is ready for review. Could you take a look before Friday?\n\nThanks!",
    },
  },
};

// A public reply: the card edits its words, never which post it answers.
export const postDraftAsk: MessageBlock = {
  kind: "ask",
  text: "X",
  approvalEffectId: "post-effect",
  status: "pending",
  actions: [
    { id: "allow", label: "Post" },
    { id: "deny", label: "Discard" },
  ],
  outgoingDraft: {
    source: "X",
    keys: { body: "text", replyTo: "reply_in_reply_to_tweet_id" },
    replyLink: "https://x.com/i/web/status/1900000000000000000",
    values: {
      kind: "post",
      replyTo: "1900000000000000000",
      body: "Thanks for trying the beta! The fix for exports ships on Friday.",
    },
  },
};
