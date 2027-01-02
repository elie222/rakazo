import { describe, expect, it } from "vitest";
import {
  applyTinyAsrEvents,
  createTinyAsrTranscriptState,
  formatTinyAsrWords,
  localTranscriptionPreference,
  resolveTinyAsrTarget,
  TINYASR_ARTIFACTS,
  TINYASR_MAX_DECOMPRESSED_BYTES,
  TINYASR_MODEL_REVISION,
  TINYASR_VAD_FILE,
  tinyAsrModelArtifact,
  tinyAsrModelUrl,
} from "./tinyasr.js";

describe("tinyasr", () => {
  it("resolves common BCP-47 locales to the right TinyASR pack and code", () => {
    expect(resolveTinyAsrTarget("en-US")).toMatchObject({
      pack: { file: "en-ru-uk.tzf" },
      lang: "en",
    });
    expect(resolveTinyAsrTarget("es-MX")).toMatchObject({
      pack: { file: "en-es-it-pt.tzf" },
      lang: "es",
    });
    expect(resolveTinyAsrTarget("pt-BR")).toMatchObject({
      pack: { file: "en-es-it-pt.tzf" },
      lang: "pt",
    });
    expect(resolveTinyAsrTarget("zh-CN")).toMatchObject({
      pack: { file: "zh.tzf" },
      lang: "zh-Hans",
    });
    expect(resolveTinyAsrTarget("zh-TW")).toMatchObject({
      pack: { file: "zh.tzf" },
      lang: "zh-Hant",
    });
    expect(resolveTinyAsrTarget("nb-NO")).toMatchObject({
      pack: { file: "nl-sv-no-da-is-af.tzf" },
      lang: "no-Bokmål",
    });
    expect(resolveTinyAsrTarget("nn-NO")).toMatchObject({
      pack: { file: "nl-sv-no-da-is-af.tzf" },
      lang: "no-Nynorsk",
    });
    expect(resolveTinyAsrTarget("he-IL")).toMatchObject({
      pack: { file: "he.tzf" },
      lang: "he",
    });
    expect(resolveTinyAsrTarget("iw-IL")).toMatchObject({
      pack: { file: "he.tzf" },
      lang: "he",
    });
    expect(resolveTinyAsrTarget("uz_Cyrl")).toMatchObject({
      pack: { file: "uz.tzf" },
      lang: "uz-Cyrl",
    });
    expect(resolveTinyAsrTarget("uz")).toMatchObject({
      pack: { file: "uz.tzf" },
      lang: "uz-Latn",
    });
    expect(resolveTinyAsrTarget("xx-ZZ")).toBeNull();
    expect(resolveTinyAsrTarget("")).toBeNull();
  });

  it("builds pinned gzipped HuggingFace model URLs without double .gz", () => {
    expect(TINYASR_MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
    expect(tinyAsrModelUrl("en-ru-uk.tzf")).toBe(
      `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${TINYASR_MODEL_REVISION}/models/en-ru-uk.tzf.gz`,
    );
    expect(tinyAsrModelUrl("silero_vad.onnx.gz")).toBe(
      `https://huggingface.co/TelegramMessenger/TinyASR/resolve/${TINYASR_MODEL_REVISION}/models/silero_vad.onnx.gz`,
    );
  });

  it("declares SHA-256 integrity metadata and bounded decompression limits for every artifact", () => {
    expect(TINYASR_ARTIFACTS.length).toBeGreaterThanOrEqual(38);
    for (const artifact of TINYASR_ARTIFACTS) {
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(artifact.gzipBytes).toBeGreaterThan(0);
      expect(artifact.maxDecompressedBytes).toBeGreaterThan(artifact.gzipBytes);
      expect(artifact.maxDecompressedBytes).toBeLessThanOrEqual(TINYASR_MAX_DECOMPRESSED_BYTES);
    }
    expect(tinyAsrModelArtifact(TINYASR_VAD_FILE)?.file).toBe("silero_vad.onnx");
    expect(tinyAsrModelArtifact("/silero_vad.onnx.gz")?.file).toBe("silero_vad.onnx");
    expect(tinyAsrModelArtifact("en-ru-uk.tzf.gz")?.file).toBe("en-ru-uk.tzf");
    expect(tinyAsrModelArtifact("nonexistent.tzf")).toBeNull();
  });

  it("reduces streaming partial, commit, replace, and eou events with join support", () => {
    const state = createTinyAsrTranscriptState();
    const r1 = applyTinyAsrEvents(state, [
      { type: "partial", open: [{ text: "Hello" }], tail: [{ text: "world" }] },
    ]);
    expect(r1).toEqual({ text: "Hello world", committed: false, endOfUtterance: false });

    const r2 = applyTinyAsrEvents(state, [
      { type: "commit", words: [{ text: "Hello," }, { text: "world." }] },
      { type: "eou", at: 1.4, p: 0.92 },
    ]);
    expect(r2).toEqual({ text: "Hello, world.", committed: true, endOfUtterance: true });

    const r3 = applyTinyAsrEvents(state, [
      { type: "partial", open: [{ text: "How" }], tail: [{ text: "are" }, { text: "you?" }] },
    ]);
    expect(r3.text).toBe("Hello, world. How are you?");

    const r4 = applyTinyAsrEvents(state, [
      {
        type: "replace",
        words: [
          { text: "Hello," },
          { text: "world." },
          { text: "\n\n" },
          { text: "How" },
          { text: "are" },
          { text: "you?" },
        ],
      },
    ]);
    expect(r4.text).toBe("Hello, world.\n\nHow are you?");
  });

  it("honors join: true without inserting spaces", () => {
    expect(
      formatTinyAsrWords([{ text: "你" }, { text: "好", join: true }, { text: "！", join: true }]),
    ).toBe("你好！");
  });

  it("parses and serializes the model-neutral local transcription preference", () => {
    expect(localTranscriptionPreference.parse(null)).toBe("system");
    expect(localTranscriptionPreference.parse("unknown")).toBe("system");
    expect(localTranscriptionPreference.parse("tinyasr")).toBe("tinyasr");
    expect(localTranscriptionPreference.serialize("tinyasr")).toBe("tinyasr");
    expect(localTranscriptionPreference.serialize("system")).toBeNull();
  });
});
