/** A `/btw` question typed in the composer, waiting for the side chat panel to ask it. */
type Seed = { botId: string; question: string };

let seed: Seed | null = null;
const watchers = new Set<() => void>();

export function seedSideChat(botId: string, question: string) {
  seed = { botId, question };
  for (const watcher of watchers) watcher();
}

export function subscribeSideChatSeed(watcher: () => void) {
  watchers.add(watcher);
  return () => {
    watchers.delete(watcher);
  };
}

export const currentSideChatSeed = () => seed;

/** Hands the waiting question to `botId`'s side chat once; another bot's seed stays. */
export function takeSideChatSeed(botId: string): string | null {
  if (seed?.botId !== botId) return null;
  const { question } = seed;
  seed = null;
  return question;
}
