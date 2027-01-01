import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { routineHandoverInstructions } from "./routine-skills.js";

describe("routineHandoverInstructions", () => {
  it("filters expanded skills by the bot's skill scope", async () => {
    const prisma = {
      space: { findFirst: async () => null },
      user: { findUnique: async () => ({ hiddenBuiltinSkills: [] }) },
      agentSkill: {
        findMany: async () => [
          {
            id: "skill-a",
            name: "digest",
            description: "Digest",
            content: "Digest instructions",
            source: "user",
            organizationId: null,
            install: null,
          },
          {
            id: "skill-b",
            name: "deploy",
            description: "Deploy",
            content: "Secret deploy instructions",
            source: "user",
            organizationId: null,
            install: null,
          },
        ],
      },
    } as unknown as PrismaClient;

    const expanded = await routineHandoverInstructions(prisma, {
      spaceId: "space-1",
      userId: "user-1",
      prompt: "Run @digest and @deploy",
      routinePromptPluginFree: true,
      routinePromptSnapshot: false,
      bot: { allSkills: false, allowedSkillIds: ["skill-a"] },
    });

    expect(expanded).toContain("Digest instructions");
    expect(expanded).not.toContain("Secret deploy instructions");
  });
});
