import type { SpeechLocale } from "@rakazo/core";
import { speechLocaleTag } from "@rakazo/core";
import { isNoveltyVoice, pickUnusedVoice } from "@rakazo/core/voice-assignment";
import { File, Paths } from "expo-file-system";
import { getLocales } from "expo-localization";
import type * as ExpoSpeech from "expo-speech";
import type { Voice } from "expo-speech";
import { Platform } from "react-native";
import { getActiveUiLocale } from "../i18n/i18n";

/** A bare id was assigned automatically; `chosen` was picked by the user, in any language. */
type Assignment = string | { chosen: string };

// Assignments stay on this device.
function assignmentsFile(): File {
  return new File(Paths.document, "rakazo-bot-voices.json");
}

async function loadAssignments(): Promise<Record<string, Assignment>> {
  try {
    const file = assignmentsFile();
    if (!file.exists) return {};
    const parsed: unknown = JSON.parse(await file.text());
    return parsed && typeof parsed === "object" ? (parsed as Record<string, Assignment>) : {};
  } catch {
    return {};
  }
}

function saveAssignments(assignments: Record<string, Assignment>): void {
  const file = assignmentsFile();
  if (!file.exists) file.create();
  file.writeSync(JSON.stringify(assignments));
}

// Serialize assignment updates so concurrent bots keep distinct voices.
let assignmentQueue: Promise<unknown> = Promise.resolve();
function serialized<T>(work: () => Promise<T>): Promise<T> {
  const run = assignmentQueue.then(work, work);
  assignmentQueue = run.catch(() => undefined);
  return run;
}

let speechModule: Promise<typeof ExpoSpeech> | undefined;
function loadSpeech() {
  speechModule ??= import("expo-speech").catch((error: unknown) => {
    speechModule = undefined;
    throw error;
  });
  return speechModule;
}

type ListedVoice = Voice & {
  localService?: boolean;
  requiresNetwork?: boolean;
  installed?: boolean;
};

function isNetworkVoice(voice: ListedVoice): boolean {
  if (voice.requiresNetwork === true) return true;
  if (voice.localService === false) return true;
  return /network/i.test(voice.identifier) || /network/i.test(voice.name ?? "");
}

/** Languages whose main regional voice is a good fallback when the device's own has none. */
const PRIMARY_VOICE_LOCALES = [
  "en",
  "de",
  "ru",
  "fr",
  "es",
  "ja",
  "zh-CN",
] as const satisfies readonly SpeechLocale[];

/** Lowercase voice locales to fall back on, best first, when the device's own has no voice. */
function primaryLocales(locale: string, region: string | undefined): string[] {
  const [language = "", country = region] = locale.split("-");
  // Outside Spain a Latin American voice sounds closer than Castilian. iOS ships Mexico's,
  // Android the United States'.
  if (language === "es" && country && country !== "es") return ["es-mx", "es-us", "es-es"];
  const primary = PRIMARY_VOICE_LOCALES.find((code) => code.split("-")[0] === language);
  return primary ? [speechLocaleTag(primary).toLowerCase()] : [];
}

function inPhoneLanguage(voice: Voice): boolean {
  const locale = getLocales()[0]?.languageTag ?? getActiveUiLocale();
  return voice.language?.toLowerCase().split("-")[0] === locale.split("-")[0]?.toLowerCase();
}

/** The offline voices a bot can speak with, those in the phone's language first. */
export async function deviceVoices(): Promise<Voice[]> {
  const Speech = await loadSpeech();
  return ((await Speech.getAvailableVoicesAsync()) as ListedVoice[])
    .filter(
      (voice) =>
        !isNetworkVoice(voice) &&
        (Platform.OS !== "android" || /-local$/i.test(voice.identifier)) &&
        !isNoveltyVoice(voice) &&
        // Android lists every language it could download; builds without `installed` can't tell.
        (inPhoneLanguage(voice) || Platform.OS !== "android" || voice.installed === true),
    )
    .sort(
      (a, b) =>
        Number(inPhoneLanguage(b)) - Number(inPhoneLanguage(a)) ||
        (a.language ?? "").localeCompare(b.language ?? "") ||
        a.identifier.localeCompare(b.identifier),
    );
}

/** "en-us-x-iol-local" reads as "iol (en-US)": the engine's names are ids, not labels. */
export function voiceLabel(voice: Voice): string {
  const code = voice.identifier.match(/-x-([a-z0-9]+)-/i)?.[1];
  const name = code ?? (voice.name !== voice.identifier ? voice.name : voice.identifier);
  return voice.language ? `${name} (${voice.language})` : name;
}

/** The voice a bot speaks with, handing it one no other bot has yet if it has none. */
export function voiceForBot(botId: string): Promise<string | undefined> {
  return serialized(async () => {
    const offered = await deviceVoices();
    if (offered.length === 0) return undefined;
    const assignments = await loadAssignments();
    const current = assignments[botId];
    const chosen = typeof current === "object" ? current.chosen : undefined;
    if (chosen && offered.some((voice) => voice.identifier === chosen)) return chosen;
    const available = offered.filter(inPhoneLanguage);
    if (available.length === 0) return undefined;
    if (typeof current === "string" && available.some((voice) => voice.identifier === current)) {
      return current;
    }
    const taken = new Set(
      Object.entries(assignments)
        .filter(([id]) => id !== botId)
        .map(([, voice]) => (typeof voice === "string" ? voice : voice.chosen)),
    );
    const deviceLocale = getLocales()[0];
    const locale = (deviceLocale?.languageTag ?? getActiveUiLocale()).toLowerCase();
    const region = deviceLocale?.regionCode?.toLowerCase();
    const sameLocale = available.filter((voice) => {
      const tag = voice.language.toLowerCase();
      return tag === locale || (region && tag.split("-").slice(1).includes(region));
    });
    const primaryRegion =
      primaryLocales(locale, region)
        .map((tag) => available.filter((voice) => voice.language.toLowerCase() === tag))
        .find((voices) => voices.length) ?? [];
    const candidates = sameLocale.length
      ? sameLocale
      : primaryRegion.length
        ? primaryRegion
        : available;
    const unused = candidates.filter((voice) => !taken.has(voice.identifier));
    const pool = unused.length ? unused : candidates;
    const higherQuality = pool.filter(
      (voice) => voice.quality === "Enhanced" || (voice.quality as string) === "Premium",
    );
    const assignable = (higherQuality.length ? higherQuality : pool).map(
      (voice) => voice.identifier,
    );
    const picked = pickUnusedVoice(assignable, taken, botId);
    saveAssignments({ ...assignments, [botId]: picked });
    return picked;
  });
}

let voiceChoices = 0;

/** Counts the voices picked for bots, so speech that looked one up can tell it is stale. */
export function botVoiceChoices(): number {
  return voiceChoices;
}

export function setVoiceForBot(botId: string, voiceId: string): Promise<void> {
  return serialized(async () => {
    saveAssignments({ ...(await loadAssignments()), [botId]: { chosen: voiceId } });
    voiceChoices += 1;
  });
}
