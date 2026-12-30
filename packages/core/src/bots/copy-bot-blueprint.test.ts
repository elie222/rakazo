import { describe, expect, it } from "vitest";
import { buildBotCopyBlueprint } from "./copy-bot-blueprint.js";

describe("buildBotCopyBlueprint", () => {
  it("copies only non-secret bot settings, memory, and skills", () => {
    const source = {
      name: "Coder",
      description: "Implements features",
      instructions: "Write minimal patches.",
      color: "#2563EB",
      avatarSet: "organic",
      modelProvider: "google",
      modelId: "gemini-helium",
      thinkingLevel: "high",
      memory: [{ title: "Conventions", content: "Use Biome." }],
      skills: [{ name: "Review", description: "Review diffs", body: "Check tests." }],
      apiKey: "secret-should-not-copy",
      credentials: [{ id: "cred-1" }],
    };
    const blueprint = buildBotCopyBlueprint(source, { name: "Coder (Project B)" });
    expect(blueprint).toEqual({
      name: "Coder (Project B)",
      description: "Implements features",
      instructions: "Write minimal patches.",
      color: "#2563EB",
      avatarSet: "organic",
      modelProvider: "google",
      modelId: "gemini-helium",
      thinkingLevel: "high",
      memory: [{ title: "Conventions", content: "Use Biome." }],
      skills: [{ name: "Review", description: "Review diffs", body: "Check tests." }],
    });
    expect("apiKey" in blueprint).toBe(false);
    expect("credentials" in blueprint).toBe(false);
  });

  it("can omit memory or skills when requested", () => {
    const blueprint = buildBotCopyBlueprint(
      {
        name: "Coder",
        memory: [{ title: "M", content: "C" }],
        skills: [{ name: "S", description: "D", body: "B" }],
      },
      { includeMemory: false, includeSkills: false },
    );
    expect(blueprint.memory).toEqual([]);
    expect(blueprint.skills).toEqual([]);
  });
});
