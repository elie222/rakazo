// Start at a stable bot-specific offset; share only when every voice is taken.
export function pickUnusedVoice(
  voices: readonly string[],
  taken: ReadonlySet<string>,
  botId: string,
) {
  let hash = 0;
  for (const char of botId) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  const start = hash % voices.length;
  for (let offset = 0; offset < voices.length; offset += 1) {
    const voice = voices[(start + offset) % voices.length];
    if (voice && !taken.has(voice)) return voice;
  }
  return voices[start] as string;
}

const NOVELTY_VOICE_NAMES = new Set([
  "albert",
  "badnews",
  "bahh",
  "bells",
  "boing",
  "bubbles",
  "cellos",
  "deranged",
  "goodnews",
  "hysterical",
  "jester",
  "junior",
  "organ",
  "princess",
  "ralph",
  "superstar",
  "trinoids",
  "whisper",
  "wobble",
  "zarvox",
]);

function noveltyKey(voice: { identifier: string; name?: string }): string {
  const named = voice.name?.trim();
  const source = named && named !== voice.identifier ? named : voice.identifier;
  const leaf = source.split(/[./]/).pop() ?? source;
  return leaf.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isNoveltyVoice(voice: { identifier: string; name?: string }): boolean {
  return NOVELTY_VOICE_NAMES.has(noveltyKey(voice));
}
