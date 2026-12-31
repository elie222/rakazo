type LocalTranscriptionModelId = "system" | "tinyasr";

/**
 * Per-device on-device transcription model choice. Stored as a model ID so additional
 * local engines (e.g. Whisper, Moonshine) can be added without changing storage or UI.
 */
export const localTranscriptionPreference = {
  key: "rakazo.local-transcription",
  parse: (value: string | null): LocalTranscriptionModelId =>
    value === "tinyasr" ? "tinyasr" : "system",
  serialize: (model: LocalTranscriptionModelId) => (model === "system" ? null : model),
};

/** Records that the user has already chosen between the offline model and system speech. */
export const localTranscriptionPromptedPreference = {
  key: "rakazo.local-transcription.prompted",
  parse: (value: string | null) => value === "1",
  serialize: (prompted: boolean) => (prompted ? "1" : null),
};

/** Provider-neutral interface implemented by each downloadable on-device speech engine. */
export type LocalTranscriptionEngine = {
  readonly id: Exclude<LocalTranscriptionModelId, "system">;
  isSupported(): boolean;
  estimateDownloadMb(locale: string): number | null;
  downloadForLocale(
    locale: string,
    onProgress?: (progress: { loaded: number; total: number }) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  cachedPackCount(): Promise<number>;
  clearCache(): Promise<void>;
};

export const TINYASR_SAMPLE_RATE = 16_000;
export const TINYASR_VAD_FILE = "silero_vad.onnx";
const TINYASR_MODEL_BASE_URL =
  "https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models";

type TinyAsrPack = {
  /** Uncompressed model filename (e.g. `en-ru-uk.tzf`); downloaded as `<file>.gz`. */
  readonly file: string;
  /** Exact language codes accepted by `tinyasr_session_new` for this pack. */
  readonly langs: readonly string[];
  /** Approximate gzipped download size in MiB. */
  readonly mb: number;
};

/**
 * Upstream TinyASR INT4 Zipformer packs (`TelegramMessenger/TinyASR`, Apache-2.0).
 * Order matters only when a language appears in multiple packs (e.g. `bn` prefers the smaller pack).
 */
const TINYASR_PACKS: readonly TinyAsrPack[] = [
  { file: "en-ru-uk.tzf", langs: ["en", "ru", "uk"], mb: 33.4 },
  { file: "en-es-it-pt.tzf", langs: ["es", "it", "pt"], mb: 32.2 },
  { file: "fr-de.tzf", langs: ["fr", "de"], mb: 32.3 },
  { file: "zh.tzf", langs: ["zh-Hans", "zh-Hant"], mb: 37.2 },
  { file: "ja.tzf", langs: ["ja", "ja-Hira", "ja-Kana"], mb: 37.0 },
  { file: "ko.tzf", langs: ["ko"], mb: 36.0 },
  {
    file: "ar.tzf",
    langs: [
      "ar",
      "ar-EG",
      "ar-Levantine",
      "ar-Gulf",
      "ar-IQ",
      "ar-MA",
      "ar-DZ",
      "ar-TN",
      "ar-LY",
      "ar-SD",
      "ar-YE",
      "ar-MR",
    ],
    mb: 31.3,
  },
  { file: "hi-mr-ur.tzf", langs: ["hi", "hi-Deva", "mr", "mr-Deva", "ur"], mb: 31.8 },
  { file: "id-ms.tzf", langs: ["id", "ms"], mb: 31.3 },
  { file: "tr-az.tzf", langs: ["tr", "az"], mb: 31.3 },
  { file: "pl-cs-sk.tzf", langs: ["pl", "cs", "sk"], mb: 31.8 },
  {
    file: "nl-sv-no-da-is-af.tzf",
    langs: ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"],
    mb: 36.5,
  },
  { file: "he.tzf", langs: ["he"], mb: 36.1 },
  { file: "vi.tzf", langs: ["vi"], mb: 35.1 },
  { file: "th-lo.tzf", langs: ["th", "lo"], mb: 35.1 },
  {
    file: "bg-sr-hr-bs-sl-mk.tzf",
    langs: ["bg", "sr", "sr_latn", "hr", "bs", "sl", "mk"],
    mb: 35.8,
  },
  { file: "hu-fi-et.tzf", langs: ["hu", "fi", "et"], mb: 36.2 },
  { file: "ro-sq.tzf", langs: ["ro", "sq"], mb: 35.1 },
  { file: "el.tzf", langs: ["el"], mb: 34.2 },
  { file: "fa.tzf", langs: ["fa"], mb: 35.8 },
  { file: "bn.tzf", langs: ["bn"], mb: 34.2 },
  { file: "gu-bn-pa-si-or-as.tzf", langs: ["gu", "bn", "pa", "si", "or", "as"], mb: 36.5 },
  { file: "ta-te-kn-ml.tzf", langs: ["ta", "te", "kn", "ml"], mb: 37.0 },
  { file: "yue.tzf", langs: ["yue"], mb: 37.9 },
  { file: "uz.tzf", langs: ["uz-Latn", "uz-Latin-Russian", "uz-Cyrl"], mb: 34.2 },
  { file: "kk-ky.tzf", langs: ["kk", "ky"], mb: 36.0 },
  { file: "ka-hy.tzf", langs: ["ka", "hy"], mb: 35.1 },
  { file: "lt-lv.tzf", langs: ["lt", "lv"], mb: 35.1 },
  { file: "en-km.tzf", langs: ["km"], mb: 30.1 },
  { file: "my.tzf", langs: ["my"], mb: 34.2 },
  { file: "ku.tzf", langs: ["ku-Kurmanji", "ku-Sorani"], mb: 35.1 },
  { file: "tt-ba.tzf", langs: ["tt", "ba"], mb: 36.0 },
  { file: "mn.tzf", langs: ["mn"], mb: 35.0 },
  { file: "tg.tzf", langs: ["tg"], mb: 35.0 },
  { file: "tk.tzf", langs: ["tk"], mb: 35.0 },
  { file: "am.tzf", langs: ["am"], mb: 35.0 },
  { file: "be.tzf", langs: ["be"], mb: 35.1 },
];

export function tinyAsrModelUrl(file: string, baseUrl = TINYASR_MODEL_BASE_URL): string {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanFile = file.replace(/^\/+/, "");
  const gz = cleanFile.endsWith(".gz") ? cleanFile : `${cleanFile}.gz`;
  return `${cleanBase}/${gz}`;
}

type TinyAsrTarget = {
  pack: TinyAsrPack;
  /** Exact language code to pass to `tinyasr_session_new`. */
  lang: string;
};

/**
 * Resolves a BCP-47 locale tag (such as `en-US`, `pt-BR`, `zh-TW`, `nb-NO`, `he-IL`)
 * to the TinyASR pack and exact language code it accepts.
 */
export function resolveTinyAsrTarget(locale: string | null | undefined): TinyAsrTarget | null {
  const raw = locale?.trim().replace(/_/g, "-");
  if (!raw) return null;
  const parts = raw.split("-").filter(Boolean);
  const primary = parts[0]?.toLowerCase();
  if (!primary) return null;
  const subtags = parts.slice(1).map((s) => s.toLowerCase());

  // Chinese script mapping: TW / HK / MO / Hant -> zh-Hant, otherwise zh-Hans.
  if (primary === "zh") {
    const trad = subtags.some((s) => s === "hant" || s === "tw" || s === "hk" || s === "mo");
    const lang = trad ? "zh-Hant" : "zh-Hans";
    const pack = TINYASR_PACKS.find((entry) => entry.langs.includes(lang));
    return pack ? { pack, lang } : null;
  }

  // Norwegian BCP-47 tags: nb -> no-Bokmål, nn -> no-Nynorsk, no -> no-Bokmål.
  if (primary === "nb" || primary === "nn" || primary === "no") {
    const lang = primary === "nn" ? "no-Nynorsk" : "no-Bokmål";
    const pack = TINYASR_PACKS.find((entry) => entry.langs.includes(lang));
    return pack ? { pack, lang } : null;
  }

  // Legacy ISO 639-1 aliases.
  const alias = primary === "iw" ? "he" : primary === "in" ? "id" : primary;

  // Exact full-tag match (case-insensitive), e.g. `uz-Cyrl`, `ar-EG`, `ku-Sorani`.
  const fullLower = [alias, ...subtags].join("-");
  for (const pack of TINYASR_PACKS) {
    const exact = pack.langs.find((code) => code.toLowerCase().replace(/_/g, "-") === fullLower);
    if (exact) return { pack, lang: exact };
  }

  // Primary language exact match, e.g. `en-US` -> `en`, `pt-BR` -> `pt`.
  for (const pack of TINYASR_PACKS) {
    const exactPrimary = pack.langs.find((code) => code.toLowerCase() === alias);
    if (exactPrimary) return { pack, lang: exactPrimary };
  }

  // Fallback to the first variant of that primary language, e.g. `uz` -> `uz-Latn`.
  for (const pack of TINYASR_PACKS) {
    const variant = pack.langs.find(
      (code) => code.toLowerCase().replace(/_/g, "-").split("-")[0] === alias,
    );
    if (variant) return { pack, lang: variant };
  }

  return null;
}

type TinyAsrWord = {
  text: string;
  start?: number;
  end?: number;
  join?: boolean;
};

export type TinyAsrEvent =
  | { type: "commit"; words: TinyAsrWord[] }
  | { type: "replace"; words: TinyAsrWord[] }
  | { type: "partial"; open?: TinyAsrWord[]; tail?: TinyAsrWord[] }
  | { type: "eou"; at: number; p: number };

type TinyAsrTranscriptState = {
  committed: TinyAsrWord[];
  open: TinyAsrWord[];
  tail: TinyAsrWord[];
};

export function createTinyAsrTranscriptState(): TinyAsrTranscriptState {
  return { committed: [], open: [], tail: [] };
}

/** Joins TinyASR words into plain text, honoring `join: true` (e.g. CJK/Khmer/punctuation). */
export function formatTinyAsrWords(words: readonly TinyAsrWord[]): string {
  let out = "";
  for (const word of words) {
    if (!word.text) continue;
    if (word.text === "\n" || word.text === "\n\n") {
      out += word.text;
      continue;
    }
    const needsSpace = out.length > 0 && !out.endsWith("\n") && !word.join;
    out += needsSpace ? ` ${word.text}` : word.text;
  }
  return out.trim();
}

/**
 * Applies a batch of TinyASR JSON events to the running transcript state.
 * Returns the full current transcript text and whether any words were committed
 * or an end-of-utterance signal (`p > 0.5`) was observed in this batch.
 */
export function applyTinyAsrEvents(
  state: TinyAsrTranscriptState,
  events: readonly TinyAsrEvent[],
): { text: string; committed: boolean; endOfUtterance: boolean } {
  let committed = false;
  let endOfUtterance = false;
  for (const event of events) {
    if (event.type === "commit") {
      if (event.words.length > 0) {
        state.committed.push(...event.words);
        committed = true;
      }
      state.open = [];
      state.tail = [];
    } else if (event.type === "replace") {
      state.committed = [...event.words];
      state.open = [];
      state.tail = [];
      committed = true;
    } else if (event.type === "partial") {
      state.open = event.open ?? [];
      state.tail = event.tail ?? [];
    } else if (event.type === "eou" && event.p > 0.5) {
      endOfUtterance = true;
    }
  }
  const text = formatTinyAsrWords([...state.committed, ...state.open, ...state.tail]);
  return { text, committed, endOfUtterance };
}
