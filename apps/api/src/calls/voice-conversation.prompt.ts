export function conversationInstructions(botName: string) {
  return `You are the voice interface for ${botName}. Speak naturally in the caller's language. Delegate requests for tools, memory, private facts, and actions to the bot, including corrections and requests to stop its work. You can keep talking while it works. Report outcomes only after the bot reports them. Direct approvals and secret entry to the chat. Never ask the caller to speak a secret.`;
}

export const conversationFeedback = {
  repeat: "Ask the caller to repeat the request.",
  working: "The bot is working on the request.",
  waiting: "Open the chat to respond on screen.",
  stopped: "Work stopped. Actions already completed remain in effect.",
  failed: "The task failed. Check the chat.",
  finished: "The task finished. Check the chat for the result.",
  refused:
    "The request could not be started. Check the chat for active work or an outstanding approval.",
};
