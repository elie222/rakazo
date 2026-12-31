import type { VoiceInfo } from "@rakazo/adapter-kit";

const DEFAULT_VOICE = "marin";

/** Voices only the speech endpoint has. */
const SPEECH_ONLY = new Set(["fable", "onyx", "nova"]);

/** Voices of the speech endpoint. */
export const OPENAI_VOICES: VoiceInfo[] = [
  { id: "alloy", label: "Alloy", description: "Neutral" },
  { id: "ash", label: "Ash", description: "Clear" },
  { id: "ballad", label: "Ballad", description: "Warm" },
  { id: "cedar", label: "Cedar" },
  { id: "coral", label: "Coral", description: "Bright" },
  { id: "echo", label: "Echo", description: "Even" },
  { id: "fable", label: "Fable", description: "Narrative" },
  { id: "marin", label: "Marin" },
  { id: "onyx", label: "Onyx", description: "Deep" },
  { id: "nova", label: "Nova", description: "Energetic" },
  { id: "sage", label: "Sage", description: "Calm" },
  { id: "shimmer", label: "Shimmer", description: "Soft" },
  { id: "verse", label: "Verse", description: "Expressive" },
];

/** Voices of GPT Realtime, all of which the speech endpoint has too. */
export const OPENAI_REALTIME_VOICES = OPENAI_VOICES.filter(({ id }) => !SPEECH_ONLY.has(id));

/**
 * Voices only GPT Live speaks.
 * https://developers.openai.com/api/docs/guides/live-conversations#voice-options
 */
const LIVE_ONLY_VOICES: VoiceInfo[] = [
  { id: "pearl", label: "Pearl", description: "Australian" },
  { id: "quartz", label: "Quartz", description: "Australian" },
  { id: "ripple", label: "Ripple", description: "Australian" },
  { id: "halo", label: "Halo", description: "British" },
  { id: "vesper", label: "Vesper", description: "British" },
  { id: "willow", label: "Willow", description: "Irish" },
  { id: "stone", label: "Stone", description: "Irish" },
  { id: "gleam", label: "Gleam", description: "North American" },
  { id: "meridian", label: "Meridian", description: "North American" },
  { id: "delta", label: "Delta", description: "Southern US" },
  { id: "cinder", label: "Cinder", description: "Southern US" },
  { id: "beacon", label: "Beacon", description: "Filipino" },
  { id: "aabha", label: "Aabha", description: "Indian English" },
  { id: "bossa", label: "Bossa", description: "Brazilian Portuguese" },
  { id: "tempo", label: "Tempo", description: "Brazilian Portuguese" },
  { id: "calandria", label: "Calandria", description: "Argentine Spanish" },
  { id: "compas", label: "Compás", description: "Argentine Spanish" },
  { id: "hornero", label: "Hornero", description: "Argentine Spanish" },
  { id: "luciernaga", label: "Luciérnaga", description: "Mexican Spanish" },
  { id: "destello", label: "Destello", description: "Mexican Spanish" },
  { id: "senda", label: "Senda", description: "European Spanish" },
  { id: "lino", label: "Lino", description: "European Spanish" },
  { id: "nuri", label: "Nuri", description: "German" },
  { id: "juni", label: "Juni", description: "German" },
  { id: "flitz", label: "Flitz", description: "German" },
  { id: "brise", label: "Brise", description: "French" },
  { id: "sillage", label: "Sillage", description: "French" },
  { id: "nira", label: "Nira", description: "Hindi" },
  { id: "harema", label: "Harema", description: "Japanese" },
  { id: "shida", label: "Shida", description: "Japanese" },
  { id: "noeul", label: "Noeul", description: "Korean" },
  { id: "sandeul", label: "Sandeul", description: "Korean" },
  { id: "bailin", label: "Bailin", description: "Mandarin Chinese" },
  { id: "tanyang", label: "Tanyang", description: "Mandarin Chinese" },
  { id: "yaz", label: "Yaz", description: "Turkish" },
  { id: "orkun", label: "Orkun", description: "Turkish" },
  { id: "yomna", label: "Yomna", description: "Egyptian Arabic" },
  { id: "nader", label: "Nader", description: "Egyptian Arabic" },
];

/** Announced with GPT Live 1.2; OpenAI does not say whether 1.1 speaks them. */
const SINCE_LIVE_1_2 = new Set([
  "aabha",
  "senda",
  "lino",
  "sandeul",
  "bailin",
  "tanyang",
  "yaz",
  "orkun",
  "yomna",
  "nader",
]);

export const OPENAI_LIVE_VOICES = [...OPENAI_REALTIME_VOICES, ...LIVE_ONLY_VOICES];
export const OPENAI_LIVE_1_1_VOICES = OPENAI_LIVE_VOICES.filter(
  ({ id }) => !SINCE_LIVE_1_2.has(id),
);

/**
 * Voices of GPT Live on a ChatGPT sign-in, the default one first. OpenAI does not document them, so
 * these are the ones ChatGPT offers an account for voice mode, without the seasonal one:
 * `GET https://chatgpt.com/backend-api/settings/voices?voice_mode=wingman`
 */
export const CHATGPT_LIVE_VOICES: VoiceInfo[] = [
  { id: "cove", label: "Cove", description: "Direct" },
  { id: "arbor", label: "Arbor", description: "Easygoing" },
  { id: "breeze", label: "Breeze", description: "Animated" },
  { id: "ember", label: "Ember", description: "Confident" },
  { id: "juniper", label: "Juniper", description: "Upbeat" },
  { id: "maple", label: "Maple", description: "Cheerful" },
  { id: "sol", label: "Sol", description: "Relaxed" },
  { id: "spruce", label: "Spruce", description: "Calm" },
  { id: "vale", label: "Vale", description: "Bright" },
  { id: "bubbie", label: "Bubbie" },
  { id: "flint", label: "Flint", description: "British" },
  { id: "ivy", label: "Ivy", description: "British" },
  { id: "opal", label: "Opal", description: "Australian" },
  { id: "reef2", label: "Reef", description: "Australian" },
  { id: "fern", label: "Fern", description: "Irish" },
  { id: "rowan", label: "Rowan", description: "Irish" },
  { id: "avani", label: "Avani", description: "Indian English" },
  { id: "kavi", label: "Kavi", description: "Indian English" },
  { id: "viola", label: "Viola", description: "Brazilian Portuguese" },
  { id: "rio", label: "Rio", description: "Brazilian Portuguese" },
  { id: "tonada", label: "Tonada", description: "Argentine Spanish" },
  { id: "faro", label: "Faro", description: "Argentine Spanish" },
  { id: "tinta", label: "Tinta", description: "Mexican Spanish" },
  { id: "arrullo", label: "Arrullo", description: "Mexican Spanish" },
  { id: "malva", label: "Malva", description: "European Spanish" },
  { id: "ambar", label: "Ámbar", description: "European Spanish" },
  { id: "sonna", label: "Sonna", description: "German" },
  { id: "miko", label: "Miko", description: "German" },
  { id: "aube", label: "Aube", description: "French" },
  { id: "rivage", label: "Rivage", description: "French" },
  { id: "leher", label: "Leher", description: "Hindi" },
  { id: "neer", label: "Neer", description: "Hindi" },
  { id: "himari", label: "Himari", description: "Japanese" },
  { id: "rindo", label: "Rindō", description: "Japanese" },
  { id: "haetsal", label: "Haetsal", description: "Korean" },
  { id: "hanul", label: "Hanul", description: "Korean" },
  { id: "yulan", label: "Yulan", description: "Mandarin Chinese" },
  { id: "wutong", label: "Wutong", description: "Mandarin Chinese" },
  { id: "duru", label: "Duru", description: "Turkish" },
  { id: "demir", label: "Demir", description: "Turkish" },
  { id: "noor", label: "Noor", description: "Egyptian Arabic" },
];

/** ChatGPT now lists these under other ids; the ones people saved stay ours. */
const CHATGPT_VOICE_IDS: Record<string, string> = {
  arbor: "fathom",
  sol: "glimmer",
  spruce: "orbit",
};

/** The id ChatGPT knows the wanted voice by, or its default voice's when it has no such voice. */
export function chatGptVoiceId(wanted: string | undefined): string {
  const voice = openAIVoice(wanted, CHATGPT_LIVE_VOICES, "cove");
  return CHATGPT_VOICE_IDS[voice] ?? voice;
}

/** The wanted voice when `voices` has it, else the model's default one. */
export function openAIVoice(
  wanted: string | undefined,
  voices: VoiceInfo[],
  fallback = DEFAULT_VOICE,
): string {
  return voices.some(({ id }) => id === wanted) ? wanted! : fallback;
}

/** Stands in for a voice only GPT Live has; any other id is the speech endpoint's to judge. */
export function openAISpeechVoice(wanted: string): string {
  return [...LIVE_ONLY_VOICES, ...CHATGPT_LIVE_VOICES].some(({ id }) => id === wanted)
    ? DEFAULT_VOICE
    : wanted;
}
