import { describe, expect, it } from "vitest";
import type { VoiceSelectorEntry } from "./voice-selector.js";
import {
  filterAndSortVoices,
  findVoiceTypeaheadMatch,
  listVoiceLanguages,
} from "./voice-selector.js";

const catalog: VoiceSelectorEntry[] = [
  { id: "v4", name: "Zara", language: "en-GB" },
  { id: "v2", name: "Elena", language: "es" },
  { id: "v1", name: "Alice", language: "en-US" },
  { id: "v3", name: "Alexandria", language: "en_US" },
  { id: "v5", name: "NoLang" },
];

describe("listVoiceLanguages", () => {
  it("returns sorted unique normalized language tags", () => {
    expect(listVoiceLanguages(catalog)).toEqual(["en-gb", "en-us", "es"]);
  });
});

describe("filterAndSortVoices", () => {
  it("sorts alphabetically with favorites pinned first", () => {
    const sorted = filterAndSortVoices(catalog, { favoriteIds: ["v4"] });
    expect(sorted.map((v) => v.name)).toEqual(["Zara", "Alexandria", "Alice", "Elena", "NoLang"]);
  });

  it("filters by primary or full language tag", () => {
    expect(filterAndSortVoices(catalog, { language: "en" }).map((v) => v.name)).toEqual([
      "Alexandria",
      "Alice",
      "Zara",
    ]);
    expect(filterAndSortVoices(catalog, { language: "en-US" }).map((v) => v.name)).toEqual([
      "Alexandria",
      "Alice",
    ]);
    expect(filterAndSortVoices(catalog, { language: "all" })).toHaveLength(catalog.length);
  });

  it("filters by multi-character query case-insensitively", () => {
    expect(filterAndSortVoices(catalog, { query: "alexa" }).map((v) => v.name)).toEqual([
      "Alexandria",
    ]);
  });
});

describe("findVoiceTypeaheadMatch", () => {
  it("prefers multi-character prefix matches over substring matches", () => {
    const ordered = filterAndSortVoices(catalog);
    expect(findVoiceTypeaheadMatch(ordered, "alexan")?.id).toBe("v3");
    expect(findVoiceTypeaheadMatch(ordered, "dria")?.id).toBe("v3");
    expect(findVoiceTypeaheadMatch(ordered, "missing")).toBeNull();
    expect(findVoiceTypeaheadMatch(ordered, "   ")).toBeNull();
  });
});
