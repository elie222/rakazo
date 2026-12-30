import { describe, expect, it } from "vitest";
import { buildTemplateInterviewPrompt } from "./bot-template-interview.prompt.js";

describe("buildTemplateInterviewPrompt", () => {
  it("uses the default scope, style, and workspace topics", () => {
    const prompt = buildTemplateInterviewPrompt({ templateName: " Chief of Staff " });
    expect(prompt).toContain('"Chief of Staff"');
    expect(prompt).toContain("scope of work");
    expect(prompt).toContain("preferred writing style");
    expect(prompt).toContain("where the work lives");
  });

  it("supports custom topics capped at three non-empty entries", () => {
    const prompt = buildTemplateInterviewPrompt({
      templateName: "Inbox Manager",
      topics: ["priority senders", " ", "reply tone", "archive rules", "extra ignored"],
    });
    expect(prompt).toContain("- priority senders");
    expect(prompt).toContain("- reply tone");
    expect(prompt).toContain("- archive rules");
    expect(prompt).not.toContain("extra ignored");
  });
});
