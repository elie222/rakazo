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
/** Pinned `TelegramMessenger/TinyASR` commit SHA so model downloads are immutable and verifiable. */
export const TINYASR_MODEL_REVISION = "0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239";
export const TINYASR_MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
const TINYASR_MODEL_BASE_URL = `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${TINYASR_MODEL_REVISION}/models`;

type TinyAsrArtifact = {
  /** Uncompressed model filename (e.g. `en-ru-uk.tzf` or `silero_vad.onnx`); downloaded as `<file>.gz`. */
  readonly file: string;
  /** Expected SHA-256 hex digest of the downloaded `.gz` artifact. */
  readonly sha256: string;
  /** Exact byte length of the downloaded `.gz` artifact. */
  readonly gzipBytes: number;
  /** Hard upper bound on decompressed bytes to guard against gzip bombs. */
  readonly maxDecompressedBytes: number;
};

type TinyAsrPack = TinyAsrArtifact & {
  /** Exact language codes accepted by `tinyasr_session_new` for this pack. */
  readonly langs: readonly string[];
  /** Approximate gzipped download size in MiB. */
  readonly mb: number;
};

function maxDecompressedBytesFor(gzipBytes: number): number {
  return Math.min(TINYASR_MAX_DECOMPRESSED_BYTES, Math.max(gzipBytes * 3, 8 * 1024 * 1024));
}

function defineArtifact(file: string, sha256: string, gzipBytes: number): TinyAsrArtifact {
  return {
    file,
    sha256,
    gzipBytes,
    maxDecompressedBytes: maxDecompressedBytesFor(gzipBytes),
  };
}

function definePack(
  file: string,
  langs: readonly string[],
  mb: number,
  sha256: string,
  gzipBytes: number,
): TinyAsrPack {
  return {
    ...defineArtifact(file, sha256, gzipBytes),
    langs,
    mb,
  };
}

const TINYASR_VAD_ARTIFACT: TinyAsrArtifact = defineArtifact(
  TINYASR_VAD_FILE,
  "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
  1_936_861,
);

/**
 * Upstream TinyASR INT4 Zipformer packs (`TelegramMessenger/TinyASR`, Apache-2.0).
 * Order matters only when a language appears in multiple packs (e.g. `bn` prefers the smaller pack).
 */
const TINYASR_PACKS: readonly TinyAsrPack[] = [
  definePack(
    "en-ru-uk.tzf",
    ["en", "ru", "uk"],
    33.4,
    "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53",
    33_400_935,
  ),
  definePack(
    "en-es-it-pt.tzf",
    ["es", "it", "pt"],
    32.2,
    "7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20",
    32_201_841,
  ),
  definePack(
    "fr-de.tzf",
    ["fr", "de"],
    32.3,
    "bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226",
    32_274_593,
  ),
  definePack(
    "zh.tzf",
    ["zh-Hans", "zh-Hant"],
    37.2,
    "533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59",
    37_248_428,
  ),
  definePack(
    "ja.tzf",
    ["ja", "ja-Hira", "ja-Kana"],
    37.0,
    "a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7",
    38_764_152,
  ),
  definePack(
    "ko.tzf",
    ["ko"],
    36.0,
    "90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0",
    37_771_646,
  ),
  definePack(
    "ar.tzf",
    [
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
    31.3,
    "ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3",
    31_288_180,
  ),
  definePack(
    "hi-mr-ur.tzf",
    ["hi", "hi-Deva", "mr", "mr-Deva", "ur"],
    31.8,
    "e3e961db0dfb0fc7508b70015280a1e7aae97d5a458840ca08b7d475e59a94ed",
    31_845_582,
  ),
  definePack(
    "id-ms.tzf",
    ["id", "ms"],
    31.3,
    "5f4dc3a9a59b4ffbac3dfcef3cbd487c1859cb3967f38c1400e7a85230ae7eac",
    31_307_736,
  ),
  definePack(
    "tr-az.tzf",
    ["tr", "az"],
    31.3,
    "8c24de3262e4615cb0734a32be7ebf9e48eaddf60d9a9bfd4f95d16bb0691a78",
    31_313_496,
  ),
  definePack(
    "pl-cs-sk.tzf",
    ["pl", "cs", "sk"],
    31.8,
    "66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd",
    31_813_763,
  ),
  definePack(
    "nl-sv-no-da-is-af.tzf",
    ["nl", "sv", "no-Bokmål", "no-Nynorsk", "da", "is", "af"],
    36.5,
    "f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234",
    38_278_216,
  ),
  definePack(
    "he.tzf",
    ["he"],
    36.1,
    "dcda824d137c690816796803af6dfccaab82beb3a1d9387e446803b12aa2d365",
    37_799_563,
  ),
  definePack(
    "vi.tzf",
    ["vi"],
    35.1,
    "57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe",
    36_794_068,
  ),
  definePack(
    "th-lo.tzf",
    ["th", "lo"],
    35.1,
    "0293cfe94a3a344c308365e348570427d6436f7bcc737da961d69eedc4c2b7d8",
    36_804_870,
  ),
  definePack(
    "bg-sr-hr-bs-sl-mk.tzf",
    ["bg", "sr", "sr_latn", "hr", "bs", "sl", "mk"],
    35.8,
    "5a0818f88129b4ca15a6e5684901329a056661d9b8b8025d69ac8bb242d9d189",
    36_792_910,
  ),
  definePack(
    "hu-fi-et.tzf",
    ["hu", "fi", "et"],
    36.2,
    "1a9748a89206e1dd0d34111d36e9c26e6ce81118da9258287601adcaaebca353",
    37_774_766,
  ),
  definePack(
    "ro-sq.tzf",
    ["ro", "sq"],
    35.1,
    "3ded1e7a2330cf38ebabbf1521d90f91ab6f3c32fbf01be009910fc190546d91",
    36_809_390,
  ),
  definePack(
    "el.tzf",
    ["el"],
    34.2,
    "d3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361",
    35_845_004,
  ),
  definePack(
    "fa.tzf",
    ["fa"],
    35.8,
    "88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f",
    35_815_690,
  ),
  definePack(
    "bn.tzf",
    ["bn"],
    34.2,
    "acf676cdf33b97072f83224a5af7af105f1a4d86d7e448b6a4afc5d387cba791",
    35_834_382,
  ),
  definePack(
    "gu-bn-pa-si-or-as.tzf",
    ["gu", "bn", "pa", "si", "or", "as"],
    36.5,
    "5199fb8981ed019731d7baa1b078043607814b9c10ee76f0ef741a4583d9c83d",
    38_290_793,
  ),
  definePack(
    "ta-te-kn-ml.tzf",
    ["ta", "te", "kn", "ml"],
    37.0,
    "650a602c38c3472f0edc7aed79419fa059dc1b8887dc2e49e2333503add04853",
    38_749_394,
  ),
  definePack(
    "yue.tzf",
    ["yue"],
    37.9,
    "8e7cce5aed5c546930259bb7f0eb5073b72194c2a403775b5b30e00c32fec29e",
    39_728_127,
  ),
  definePack(
    "uz.tzf",
    ["uz-Latn", "uz-Latin-Russian", "uz-Cyrl"],
    34.2,
    "28593eb4d94907077162a508c3953913e25ee1ae7e1c49888812e86e4a955546",
    34_192_838,
  ),
  definePack(
    "kk-ky.tzf",
    ["kk", "ky"],
    36.0,
    "9af0bc3bb49824d7c5e02a9f81118b19d5d8984af75479a8ab18e8e0ccc7bd12",
    37_766_858,
  ),
  definePack(
    "ka-hy.tzf",
    ["ka", "hy"],
    35.1,
    "28977ea8f4dae34968e1bc8f717dc8c34773fdbad97e5991c4fa369e22e5d73b",
    36_813_389,
  ),
  definePack(
    "lt-lv.tzf",
    ["lt", "lv"],
    35.1,
    "908d833e27a77289c20ff114b9567e45836d33eb7b79af037df649906b7d6991",
    36_807_639,
  ),
  definePack(
    "en-km.tzf",
    ["km"],
    30.1,
    "3c967ecf85208ef859f8610084df306b844f01a82f072aeda1413f960774d590",
    30_127_841,
  ),
  definePack(
    "my.tzf",
    ["my"],
    34.2,
    "d0deec7b8c745e5f66424c3b98e745d300b0c5f881372a040216dfcbdffda7ce",
    35_838_550,
  ),
  definePack(
    "ku.tzf",
    ["ku-Kurmanji", "ku-Sorani"],
    35.1,
    "142e1985f19571e75761fecd7d40d27d67f6c21090e4245cdebbb28205b08ae8",
    36_787_158,
  ),
  definePack(
    "tt-ba.tzf",
    ["tt", "ba"],
    36.0,
    "3417ec872ce7cd9fff0935534a01d788d05b66d5c3e1b6c84f2b46d020442052",
    37_754_681,
  ),
  definePack(
    "mn.tzf",
    ["mn"],
    35.0,
    "4ad0c074a4996f2e7de27a96504b5967fb53dc218b1c701c7c7b34d87f50f295",
    36_715_471,
  ),
  definePack(
    "tg.tzf",
    ["tg"],
    35.0,
    "362f72d70df36b7c7dfeb78b440165d2c3035468dcb39eed0997aa371ebe2f69",
    36_742_394,
  ),
  definePack(
    "tk.tzf",
    ["tk"],
    35.0,
    "17c8a03f92f6a80f3d20536fea81b685b8fe801f7b2226c767cf0f27fb27c967",
    36_778_359,
  ),
  definePack(
    "am.tzf",
    ["am"],
    35.0,
    "51a75b6df8bdc1b1d220015c5a9849499dfe63b8e1c59b7e9d4fa5777f6bb827",
    36_730_123,
  ),
  definePack(
    "be.tzf",
    ["be"],
    35.1,
    "550c75a2e67f7d9a8f9a294a30d174ea3d4e6823035ce7905581f034c406f744",
    36_771_925,
  ),
];

export const TINYASR_ARTIFACTS: readonly TinyAsrArtifact[] = [
  TINYASR_VAD_ARTIFACT,
  ...TINYASR_PACKS,
];

const TINYASR_ARTIFACTS_BY_FILE = new Map<string, TinyAsrArtifact>(
  TINYASR_ARTIFACTS.map((artifact) => [artifact.file, artifact]),
);

export function tinyAsrModelArtifact(file: string): TinyAsrArtifact | null {
  const cleanFile = file.replace(/^\/+/, "").replace(/\.gz$/, "");
  return TINYASR_ARTIFACTS_BY_FILE.get(cleanFile) ?? null;
}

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
