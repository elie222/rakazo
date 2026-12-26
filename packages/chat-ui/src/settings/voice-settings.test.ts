import { expect, it } from "vitest";
import { voicePickers } from "./voice-settings.js";

it("groups regions, opens the saved region and respects an explicit switch to an unconnected one", () => {
  const base = { description: "", transcribe: false };
  const catalog = [
    { ...base, id: "single", name: "Single" },
    { ...base, id: "a", name: "Speech A", region: { group: "Speech", label: "A" } },
    { ...base, id: "b", name: "Speech B", region: { group: "Speech", label: "B" } },
  ];
  const saved = [{ provider: "b" }];
  expect(voicePickers(catalog, "single", saved)).toEqual({
    providers: [
      { value: "single", label: "Single", connected: false },
      { value: "b", label: "Speech", connected: true },
    ],
    regions: [],
    hiddenSelfHosted: false,
  });
  const switched = voicePickers(catalog, "a", saved);
  expect(switched.providers[1]).toEqual({ value: "a", label: "Speech", connected: false });
  expect(switched.regions).toEqual([
    { value: "a", label: "A" },
    { value: "b", label: "B" },
  ]);
});
